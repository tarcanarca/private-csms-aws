import type { DriverView } from '@csms/contracts';
import { deriveDriverGroupToken, NotFoundError } from '@csms/domain-access';
import {
  INITIAL_STATE,
  type NewReservation,
  type ReservationRepository,
  type ReservationTx,
  type StationReservationFacts,
  type StoredReservation,
} from '@csms/domain-reservations';
import type { StationRecord } from '@csms/domain-stations';
import { describe, expect, it, vi } from 'vitest';
import {
  ConflictingReservationKeyError,
  REFUSAL_HTTP,
  ReservationRefusedError,
  ReservationService,
  toReservationView,
  type ReservationRefusal,
} from './reservation-service.js';

const NOW = new Date('2027-01-01T12:00:00Z');
const POLICY = { heartbeatIntervalSeconds: 300, retryIntervalSeconds: 60 };
const DRIVER_ID = '0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d';
const TOKEN = deriveDriverGroupToken(DRIVER_ID);
const IN_HOUR = new Date(NOW.getTime() + 3_600_000).toISOString();

const facts = (over: Partial<StationReservationFacts> = {}): StationReservationFacts => ({
  protocolVersion: '1.6',
  connectors: [{ connectorId: 1, status: 'Available' }, { connectorId: 2, status: 'Available' }],
  evseConnectors: [],
  occupiedSlotIds: [],
  inventoryObservedAt: '2027-01-01T11:30:00.000Z',
  capability: { support: 'Supported', enabled: null },
  capabilityObservedAt: '2027-01-01T11:00:00.000Z',
  ...over,
});
const station = (over: Partial<StationRecord> = {}): StationRecord => ({
  stationId: 'CS-1', registrationStatus: 'Accepted', vendor: null, model: null, serialNumber: null, firmwareVersion: null,
  protocolVersion: '1.6', lastBootAt: null, bootCount: 1, createdAt: NOW.toISOString(), lastSeenAt: NOW.toISOString(), ...over,
});
const driver = (over: Partial<DriverView> = {}): DriverView => ({ id: DRIVER_ID, displayName: 'D', active: true, rowVersion: 1, createdAt: NOW.toISOString(), ...over });

/** In-memory ReservationRepository. Records the order of lock and write calls, and rolls back on a throw like a transaction. */
function memory(initial: { facts?: StationReservationFacts | null; existing?: StoredReservation[] } = {}) {
  let rows: StoredReservation[] = [...(initial.existing ?? [])];
  let enqueued: Array<{ reservationId: string; operation: string }> = [];
  const calls: string[] = [];
  let seq = 0;
  const stationFacts = initial.facts === undefined ? facts() : initial.facts;
  const tx: ReservationTx = {
    lockDriverForReservations: async (id) => void calls.push(`lockDriver:${id}`),
    lockStationForReservations: async (id) => (calls.push(`lockStation:${id}`), true),
    insertReservation: async (r: NewReservation, now) => {
      const existing = rows.find((x) => x.requestIdempotencyKey === r.requestIdempotencyKey);
      if (existing) return { reservation: existing, created: false };
      calls.push('insert');
      const row: StoredReservation = {
        ...r, id: `r${++seq}`, wireReservationId: seq, state: INITIAL_STATE, lastChargerStatus: null, consumedSessionId: null, rowVersion: 1, createdAt: now, updatedAt: now,
      };
      rows.push(row);
      return { reservation: row, created: true };
    },
    findById: async (id) => rows.find((r) => r.id === id) ?? null,
    findByIdempotencyKey: async (k) => rows.find((r) => r.requestIdempotencyKey === k) ?? null,
    listForStation: async (s) => rows.filter((r) => r.stationId === s),
    listOpenForDriver: async (d) => rows.filter((r) => r.driverId === d),
    listOpenForStation: async (s) => rows.filter((r) => r.stationId === s),
    list: async (f, limit) => rows.filter((r) => (!f.stationId || r.stationId === f.stationId) && (!f.driverId || r.driverId === f.driverId)).slice(0, limit),
    readStationFacts: async () => stationFacts,
    enqueueOperation: async (reservationId, operation) => (calls.push(`enqueue:${operation}`), enqueued.push({ reservationId, operation }), { commandId: `c${enqueued.length}`, created: true }),
    setState: async () => true,
  };
  const repo: ReservationRepository = {
    async withTransaction(work) {
      const snapshot = { rows: [...rows], enqueued: [...enqueued] };
      try {
        return await work(tx);
      } catch (err) {
        rows = snapshot.rows;
        enqueued = snapshot.enqueued;
        throw err;
      }
    },
  };
  return { repo, calls, rows: () => rows, enqueued: () => enqueued };
}

function setup(o: { facts?: StationReservationFacts | null; station?: StationRecord | null; driver?: DriverView | null; enabled?: boolean; existing?: StoredReservation[] } = {}) {
  const mem = memory({ facts: o.facts === undefined ? facts() : o.facts, ...(o.existing && { existing: o.existing }) });
  const access = { getDriver: vi.fn(async () => (o.driver === undefined ? driver() : o.driver)) };
  const stations = { getStation: vi.fn(async () => (o.station === undefined ? station() : o.station)) };
  const info = vi.fn();
  const service = new ReservationService(mem.repo, access, stations, POLICY, { info }, { enabled: o.enabled ?? true, clock: () => NOW });
  return { service, mem, access, stations, info };
}
const req = (over: Partial<{ driverId: string; expiresAt: string }> = {}) => ({ driverId: DRIVER_ID, expiresAt: IN_HOUR, ...over });
const refusal = async (p: Promise<unknown>): Promise<ReservationRefusal> => {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(ReservationRefusedError);
  return (err as ReservationRefusedError).refusal;
};

describe('ReservationService.create (ADR 0009 D4, D10)', () => {
  it('is refused when creation is not enabled, before it reads anything', async () => {
    const t = setup({ enabled: false });
    expect(await refusal(t.service.create('CS-1', 'k', req()))).toBe('reservations_disabled');
    expect(t.stations.getStation).not.toHaveBeenCalled();
    expect(t.mem.calls).toEqual([]);
  });

  it('takes the driver lock before the station lock, then writes the reservation and its ReserveNow together', async () => {
    const t = setup();
    const r = await t.service.create('CS-1', 'k', req());
    expect(r.created).toBe(true);
    expect(t.mem.calls).toEqual([`lockDriver:${DRIVER_ID}`, 'lockStation:CS-1', 'insert', 'enqueue:ReserveNow']);
    expect(t.mem.enqueued()).toEqual([{ reservationId: r.reservation.id, operation: 'ReserveNow' }]);
    expect(r.reservation).toMatchObject({ stationId: 'CS-1', driverId: DRIVER_ID, lifecycle: 'Active', enforcement: 'Pending', availabilityBasis: 'live' });
  });

  it('stores the group token for the charger but never puts it in the view or the log', async () => {
    const t = setup();
    const r = await t.service.create('CS-1', 'k', req());
    expect(t.mem.rows()[0]!.driverGroupToken).toBe(TOKEN);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect(JSON.stringify(t.info.mock.calls)).not.toContain(TOKEN);
    expect(JSON.stringify(toReservationView(t.mem.rows()[0]!))).not.toContain(TOKEN);
  });

  it('answers a replay with the stored reservation and writes nothing', async () => {
    const t = setup();
    const first = await t.service.create('CS-1', 'k', req());
    t.mem.calls.length = 0;
    const again = await t.service.create('CS-1', 'k', req({ expiresAt: new Date(IN_HOUR).toISOString().replace('Z', '+00:00') }));
    expect(again).toEqual({ reservation: first.reservation, created: false });
    expect(t.mem.calls).toEqual([]);
    expect(t.mem.rows()).toHaveLength(1);
  });

  it('refuses the same key for another driver, expiry or station', async () => {
    const t = setup();
    await t.service.create('CS-1', 'k', req());
    for (const [station, body] of [
      ['CS-1', req({ driverId: '11111111-1111-4111-8111-111111111111' })],
      ['CS-1', req({ expiresAt: new Date(NOW.getTime() + 7_200_000).toISOString() })],
      ['CS-2', req()],
    ] as const) {
      await expect(t.service.create(station, 'k', body)).rejects.toBeInstanceOf(ConflictingReservationKeyError);
    }
  });

  it('answers a request that lost a race for the same key with the winner', async () => {
    const t = setup();
    const winner = (await t.service.create('CS-1', 'k', req())).reservation;
    // The replay check before the transaction saw nothing (the winner committed after it); the check under the locks sees it.
    const origFind = t.mem.repo.withTransaction.bind(t.mem.repo);
    let first = true;
    const racing: ReservationRepository = {
      withTransaction: (work) =>
        origFind(async (tx) => work(first ? ((first = false), { ...tx, findByIdempotencyKey: async () => null }) : tx)),
    };
    const service = new ReservationService(racing, { getDriver: async () => driver() }, { getStation: async () => station() }, POLICY, { info: () => undefined }, { enabled: true, clock: () => NOW });
    const r = await service.create('CS-1', 'k', req());
    expect(r).toEqual({ reservation: winner, created: false });
    expect(t.mem.rows()).toHaveLength(1);
  });

  it('answers NotFound for an unknown station or driver', async () => {
    await expect(setup({ station: null }).service.create('CS-1', 'k', req())).rejects.toBeInstanceOf(NotFoundError);
    await expect(setup({ driver: null }).service.create('CS-1', 'k', req())).rejects.toBeInstanceOf(NotFoundError);
    await expect(setup({ facts: null }).service.create('CS-1', 'k', req())).rejects.toBeInstanceOf(NotFoundError);
  });

  it('records last_known when the station has not been seen within twice the heartbeat interval', async () => {
    const stale = new Date(NOW.getTime() - 2 * 300_000 - 1).toISOString();
    const t = setup({ station: station({ lastSeenAt: stale }) });
    expect((await t.service.create('CS-1', 'k', req())).reservation.availabilityBasis).toBe('last_known');
    const edge = setup({ station: station({ lastSeenAt: new Date(NOW.getTime() - 2 * 300_000).toISOString() }) });
    expect((await edge.service.create('CS-1', 'k', req())).reservation.availabilityBasis).toBe('live');
    expect((await setup({ station: station({ lastSeenAt: null }) }).service.create('CS-1', 'k', req())).reservation.availabilityBasis).toBe('last_known');
  });

  it('records the older of the inventory and capability observation times', async () => {
    const t = setup();
    expect((await t.service.create('CS-1', 'k', req())).reservation.availabilityObservedAt).toBe('2027-01-01T11:00:00.000Z');
    const only = setup({ facts: facts({ capabilityObservedAt: null }) });
    expect((await only.service.create('CS-1', 'k', req())).reservation.availabilityObservedAt).toBe('2027-01-01T11:30:00.000Z');
    const none = setup({ facts: facts({ capabilityObservedAt: null, inventoryObservedAt: null }) });
    expect((await none.service.create('CS-1', 'k', req())).reservation.availabilityObservedAt).toBeNull();
  });

  describe('refusals write nothing', () => {
    const cases: Array<[ReservationRefusal, Parameters<typeof setup>[0], Partial<{ expiresAt: string }>?]> = [
      ['invalid_expiry', {}, { expiresAt: new Date(NOW.getTime() + 60_000).toISOString() }],
      ['invalid_expiry', {}, { expiresAt: new Date(NOW.getTime() + 25 * 3_600_000).toISOString() }],
      ['driver_inactive', { driver: driver({ active: false }) }],
      ['capability_unknown', { facts: facts({ capability: { support: 'Unknown', enabled: null } }) }],
      ['not_supported', { facts: facts({ capability: { support: 'Unsupported', enabled: null } }) }],
      ['not_supported', { facts: facts({ capability: { support: 'Supported', enabled: false } }) }],
      ['no_inventory', { facts: facts({ connectors: [] }) }],
      ['no_capacity', { facts: facts({ connectors: [{ connectorId: 1, status: 'Faulted' }] }) }],
      ['no_capacity', { facts: facts({ occupiedSlotIds: [1, 2] }) }],
      ['no_inventory', { facts: facts({ protocolVersion: '2.0.1', connectors: [], evseConnectors: [] }) }],
      ['no_capacity', { facts: facts({ protocolVersion: '2.0.1', connectors: [], evseConnectors: [{ evseId: 1, connectorId: 1, status: 'Faulted' }] }) }],
      ['capability_unknown', { facts: facts({ protocolVersion: null, connectors: [], capability: { support: 'Unknown', enabled: null } }) }],
    ];
    it.each(cases)('%s', async (expected, o, body) => {
      const t = setup(o);
      expect(await refusal(t.service.create('CS-1', 'k', req(body)))).toBe(expected);
      expect(t.mem.rows()).toHaveLength(0);
      expect(t.mem.enqueued()).toEqual([]);
    });
  });

  it('reserves OCPP 2.0.1 stations by EVSE: connectors of one EVSE are one slot, and the connector inventory is not used', async () => {
    const evse = (evseId: number, connectorId: number, status: string | null = 'Available') => ({ evseId, connectorId, status });
    const twoConnectorsOnOneEvse = facts({ protocolVersion: '2.0.1', connectors: [], evseConnectors: [evse(1, 1), evse(1, 2)] });
    const t = setup({ facts: twoConnectorsOnOneEvse, station: station({ protocolVersion: '2.0.1' }) });
    expect((await t.service.create('CS-1', 'k', req())).created).toBe(true);
    // One EVSE is one slot: a second driver finds none, although the EVSE has two connectors.
    const other = '11111111-1111-4111-8111-111111111111';
    const second = new ReservationService(t.mem.repo, { getDriver: async () => driver({ id: other }) }, { getStation: async () => station() }, POLICY, { info: () => undefined }, { enabled: true, clock: () => NOW });
    expect(await refusal(second.create('CS-1', 'k2', req({ driverId: other })))).toBe('no_capacity');
    // A second EVSE makes room.
    const roomy = setup({ facts: facts({ protocolVersion: '2.0.1', connectors: [], evseConnectors: [evse(1, 1), evse(2, 1)] }) });
    expect((await roomy.service.create('CS-1', 'k', req())).created).toBe(true);
    // An EVSE whose connectors are all faulted or unavailable is no slot, EVSE 0 is the station and never a slot.
    const none = setup({ facts: facts({ protocolVersion: '2.0.1', connectors: [], evseConnectors: [evse(0, 1), evse(1, 1, 'Faulted'), evse(1, 2, 'Unavailable')] }) });
    expect(await refusal(none.service.create('CS-1', 'k', req()))).toBe('no_capacity');
  });

  it('counts conflict-active reservations at the station and at other stations for the driver', async () => {
    const held = (over: Partial<StoredReservation>): StoredReservation => ({
      id: 'x', requestIdempotencyKey: 'x', stationId: 'CS-1', driverId: 'other', driverGroupToken: 'A'.repeat(20), wireReservationId: 99, state: INITIAL_STATE,
      expiresAt: IN_HOUR, availabilityBasis: 'live', availabilityObservedAt: null, lastChargerStatus: null, consumedSessionId: null, rowVersion: 1,
      createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(), ...over,
    });
    // two slots, one already held by someone else: one is left
    const one = setup({ existing: [held({ id: 'a', requestIdempotencyKey: 'a', driverId: 'someone' })] });
    expect((await one.service.create('CS-1', 'k', req())).created).toBe(true);
    // the same driver holds one at another station
    const other = setup({ existing: [held({ id: 'b', requestIdempotencyKey: 'b', stationId: 'CS-9', driverId: DRIVER_ID })] });
    expect(await refusal(other.service.create('CS-1', 'k', req()))).toBe('driver_has_reservation');
    // a reservation that already expired holds nothing
    const expired = setup({ existing: [held({ id: 'c', requestIdempotencyKey: 'c', driverId: DRIVER_ID, expiresAt: new Date(NOW.getTime() - 1).toISOString() })] });
    expect((await expired.service.create('CS-1', 'k', req())).created).toBe(true);
    // a rejected one holds nothing either
    const rejected = setup({ existing: [held({ id: 'd', requestIdempotencyKey: 'd', driverId: DRIVER_ID, state: { lifecycle: 'Active', enforcement: 'Rejected' } })] });
    expect((await rejected.service.create('CS-1', 'k', req())).created).toBe(true);
  });

  it('rolls back the reservation when its ReserveNow cannot be written', async () => {
    const t = setup();
    const orig = t.mem.repo.withTransaction.bind(t.mem.repo);
    const failing: ReservationRepository = { withTransaction: (work) => orig((tx) => work({ ...tx, enqueueOperation: async () => { throw new Error('outbox down'); } })) };
    const service = new ReservationService(failing, { getDriver: async () => driver() }, { getStation: async () => station() }, POLICY, { info: () => undefined }, { enabled: true, clock: () => NOW });
    await expect(service.create('CS-1', 'k', req())).rejects.toThrow('outbox down');
    expect(t.mem.rows()).toHaveLength(0);
  });
});

describe('refusal answers', () => {
  const all: ReservationRefusal[] = [
    'reservations_disabled', 'invalid_expiry', 'driver_inactive', 'driver_has_reservation',
    'capability_unknown', 'not_supported', 'no_inventory', 'no_capacity',
  ];
  it('every refusal has its own status and code, 4xx except a disabled feature', () => {
    expect(Object.keys(REFUSAL_HTTP).sort()).toEqual([...all].sort());
    expect(new Set(Object.values(REFUSAL_HTTP).map((v) => v.code)).size).toBe(all.length);
    for (const r of all) expect(REFUSAL_HTTP[r].status).toBe(r === 'reservations_disabled' ? 503 : r === 'invalid_expiry' || r === 'driver_inactive' ? 422 : 409);
  });
  it('the message never contains an id or a token', () => {
    for (const r of all) expect(new ReservationRefusedError(r).message).not.toMatch(/[0-9A-F]{20}/);
  });
});
