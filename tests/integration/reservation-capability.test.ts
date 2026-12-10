import { Writable } from 'node:stream';
import type { ReservationCapabilityReport } from '@csms/contracts';
import { createLogger } from '@csms/observability';
import { PgStationCapabilityRepository } from '@csms/persistence';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestCharger } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { INTERNAL_TOKEN, operator, startControl, startGateway } from '../support/stack.js';

// ADR 0009 D3 (capacity) and D9 (capability discovery), Phase 5 task 3.
const CONN_A = '11111111-1111-4111-8111-111111111111';
const CONN_B = '22222222-2222-4222-8222-222222222222';
const T0 = new Date('2027-01-01T10:00:00Z');
const at = (s: number) => new Date(T0.getTime() + s * 1000).toISOString();

type Support = 'Supported' | 'Unsupported' | 'Unknown';
const observed = (o: { support?: Support; enabled?: boolean | null; connectionId?: string; ocppMessageId?: string; probedAt?: string } = {}): ReservationCapabilityReport => ({
  connectionId: o.connectionId ?? CONN_A,
  ocppVersion: '1.6',
  ocppMessageId: o.ocppMessageId ?? 'p1',
  probedAt: o.probedAt ?? at(0),
  result: { outcome: 'Observed', observation: { support: o.support ?? 'Supported', enabled: o.enabled ?? null, evidence: { reservationProfile: 'listed' } } },
});
const failed = (over: Partial<ReservationCapabilityReport> = {}): ReservationCapabilityReport => ({
  connectionId: CONN_A, ocppVersion: '1.6', ocppMessageId: 'p2', probedAt: at(10), result: { outcome: 'Failed', failure: 'timeout' }, ...over,
});

describe('station capability repository against PostgreSQL (ADR 0009 D9)', () => {
  let db: TestDatabase;
  let repo: PgStationCapabilityRepository;
  let n = 0;
  beforeAll(async () => {
    db = await createTestDatabase();
    repo = new PgStationCapabilityRepository(db.pool);
  });
  afterAll(async () => db.drop());

  async function station(connection: string | null = CONN_A): Promise<string> {
    const id = `CAP-${++n}`;
    await db.pool.query(`INSERT INTO station.station (station_id, protocol_version, connected_connection_id) VALUES ($1, '1.6', $2)`, [id, connection]);
    return id;
  }
  const events = async (id: string) => (await db.pool.query(`SELECT * FROM station.capability_probe_event WHERE station_id = $1 ORDER BY id`, [id])).rows;

  it('reports a station that was never probed as Unknown without an observation', async () => {
    expect(await repo.getReservationCapability(await station())).toEqual({
      support: 'Unknown', enabled: null, ocppVersion: null, observedAt: null, evidence: {}, lastProbeAt: null, lastProbeOutcome: null, lastProbeFailure: null,
    });
  });
  it('makes an observation from the current connection the current capability and keeps the evidence', async () => {
    const id = await station();
    expect(await repo.recordReservationCapability(id, observed())).toEqual({ recorded: true, applied: true });
    expect(await repo.getReservationCapability(id)).toEqual({
      support: 'Supported', enabled: null, ocppVersion: '1.6', observedAt: at(0), evidence: { reservationProfile: 'listed' },
      lastProbeAt: at(0), lastProbeOutcome: 'Observed', lastProbeFailure: null,
    });
    expect((await events(id)).map((e) => [e.outcome, e.support, e.applied])).toEqual([['Observed', 'Supported', true]]);
  });
  it('keeps a report from another connection as evidence only', async () => {
    const id = await station(CONN_B);
    expect(await repo.recordReservationCapability(id, observed())).toEqual({ recorded: true, applied: false });
    expect((await repo.getReservationCapability(id)).support).toBe('Unknown');
    expect((await events(id)).map((e) => e.applied)).toEqual([false]);
    // A station that has no recorded connection yet is not "current" either.
    const none = await station(null);
    expect(await repo.recordReservationCapability(none, observed())).toEqual({ recorded: true, applied: false });
  });
  it('a stale connection cannot overwrite what the current one reported', async () => {
    const id = await station(CONN_B);
    await repo.recordReservationCapability(id, observed({ connectionId: CONN_B, ocppMessageId: 'b', support: 'Supported', probedAt: at(0) }));
    expect(await repo.recordReservationCapability(id, observed({ connectionId: CONN_A, ocppMessageId: 'a', support: 'Unsupported', probedAt: at(50) }))).toEqual({ recorded: true, applied: false });
    expect((await repo.getReservationCapability(id)).support).toBe('Supported');
  });
  it('a failed probe updates the probe health and never erases the last observation', async () => {
    const id = await station();
    await repo.recordReservationCapability(id, observed({ support: 'Supported', enabled: true }));
    expect(await repo.recordReservationCapability(id, failed())).toEqual({ recorded: true, applied: true });
    expect(await repo.getReservationCapability(id)).toMatchObject({
      support: 'Supported', enabled: true, observedAt: at(0), evidence: { reservationProfile: 'listed' },
      lastProbeAt: at(10), lastProbeOutcome: 'Failed', lastProbeFailure: 'timeout',
    });
  });
  it('a failed first probe leaves the station Unknown with no observation, and a later success replaces it', async () => {
    const id = await station();
    await repo.recordReservationCapability(id, failed());
    expect(await repo.getReservationCapability(id)).toMatchObject({ support: 'Unknown', observedAt: null, lastProbeOutcome: 'Failed', lastProbeFailure: 'timeout' });
    await repo.recordReservationCapability(id, observed({ ocppMessageId: 'ok', probedAt: at(20), support: 'Unsupported' }));
    expect(await repo.getReservationCapability(id)).toMatchObject({ support: 'Unsupported', observedAt: at(20), lastProbeOutcome: 'Observed', lastProbeFailure: null });
  });
  it('an older probe never overwrites a newer one, and an equal time does not either', async () => {
    const id = await station();
    await repo.recordReservationCapability(id, observed({ ocppMessageId: 'new', probedAt: at(100), support: 'Supported' }));
    expect(await repo.recordReservationCapability(id, observed({ ocppMessageId: 'old', probedAt: at(50), support: 'Unsupported' }))).toEqual({ recorded: true, applied: false });
    expect(await repo.recordReservationCapability(id, observed({ ocppMessageId: 'same', probedAt: at(100), support: 'Unsupported' }))).toEqual({ recorded: true, applied: false });
    expect(await repo.getReservationCapability(id)).toMatchObject({ support: 'Supported', observedAt: at(100) });
    expect((await events(id)).map((e) => e.applied)).toEqual([true, false, false]);
  });
  it('is idempotent on the probe call: a resend stores nothing and returns the first answer', async () => {
    const id = await station();
    const report = observed();
    expect(await repo.recordReservationCapability(id, report)).toEqual({ recorded: true, applied: true });
    expect(await repo.recordReservationCapability(id, report)).toEqual({ recorded: true, applied: true });
    const stale = await station(CONN_B);
    await repo.recordReservationCapability(stale, report);
    expect(await repo.recordReservationCapability(stale, report)).toEqual({ recorded: true, applied: false });
    expect(await events(id)).toHaveLength(1);
  });
  it('does not know a station that does not exist', async () => {
    expect(await repo.recordReservationCapability('NOPE', observed())).toBeNull();
    expect(await repo.getCapacityFacts('NOPE')).toBeNull();
  });
  it('refuses an inconsistent event row at the database', async () => {
    const id = await station();
    const insert = (outcome: string, support: string | null, failure: string | null) =>
      db.pool.query(
        `INSERT INTO station.capability_probe_event (station_id, connection_id, ocpp_message_id, ocpp_version, probed_at, outcome, support, failure)
         VALUES ($1, $2, $3, '1.6', now(), $4, $5, $6)`,
        [id, CONN_A, `bad-${Math.random()}`, outcome, support, failure],
      );
    await expect(insert('Observed', null, null)).rejects.toThrow(/capability_probe_event_shape/);
    await expect(insert('Observed', 'Supported', 'timeout')).rejects.toThrow(/capability_probe_event_shape/);
    await expect(insert('Failed', 'Supported', 'timeout')).rejects.toThrow(/capability_probe_event_shape/);
    await expect(insert('Failed', null, null)).rejects.toThrow(/capability_probe_event_shape/);
    await insert('Observed', 'Supported', null);
    await insert('Failed', null, 'timeout');
  });
});

describe('capacity facts against PostgreSQL (ADR 0009 D3)', () => {
  let db: TestDatabase;
  let repo: PgStationCapabilityRepository;
  beforeAll(async () => {
    db = await createTestDatabase();
    repo = new PgStationCapabilityRepository(db.pool);
  });
  afterAll(async () => db.drop());

  const hash = 'a'.repeat(64);
  async function session16(stationId: string, connectorId: number, state: 'Active' | 'Completed'): Promise<void> {
    await db.pool.query(`INSERT INTO station.connector (station_id, connector_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [stationId, connectorId]);
    await db.pool.query(
      `INSERT INTO session.charging_session (station_id, connector_id, id_tag_hash, id_tag_hint, authorization_status, started_at, meter_start_wh,
         state, start_connection_id, start_ocpp_message_id, received_at)
       VALUES ($1, $2, $3, '****AAAA', 'Accepted', now() + ($2::int * interval '1 second'), 1, $4, $5, 'm', now())`,
      [stationId, connectorId, hash, state, CONN_A],
    );
  }
  async function session201(stationId: string, evseId: number, txId: string, state: 'Active' | 'Completed'): Promise<void> {
    await db.pool.query(
      // A 2.0.1 row sets transaction_id and connector_id to NULL explicitly: their column defaults serve 1.6 (migration 0006).
      `INSERT INTO session.charging_session (station_id, ocpp_version, transaction_id, connector_id, evse_id, evse_connector_id, external_transaction_id,
         started_at, state, start_connection_id, start_ocpp_message_id, received_at)
       VALUES ($1, '2.0.1', NULL, NULL, $2, 1, $3, now(), $4, $5, 'm', now())`,
      [stationId, evseId, txId, state, CONN_A],
    );
  }

  it('has no slots before the first boot', async () => {
    await db.pool.query(`INSERT INTO station.station (station_id) VALUES ('FACT-0')`);
    expect(await repo.getCapacityFacts('FACT-0')).toEqual({ protocolVersion: null, connectors: [], evseConnectors: [], occupiedSlotIds: [], observedAt: null });
  });
  it('reads 1.6 connectors with their status, the connectors with an Active session, and the latest status time', async () => {
    await db.pool.query(`INSERT INTO station.station (station_id, protocol_version) VALUES ('FACT-16', '1.6')`);
    await db.pool.query(
      `INSERT INTO station.connector (station_id, connector_id, status, status_at) VALUES
         ('FACT-16', 0, 'Available', '2027-01-01T10:00:00Z'), ('FACT-16', 1, 'Available', '2027-01-01T10:05:00Z'),
         ('FACT-16', 2, 'Faulted', '2027-01-01T10:03:00Z'), ('FACT-16', 3, NULL, NULL)`,
    );
    await session16('FACT-16', 1, 'Active');
    await session16('FACT-16', 3, 'Completed');
    expect(await repo.getCapacityFacts('FACT-16')).toEqual({
      protocolVersion: '1.6',
      connectors: [
        { connectorId: 0, status: 'Available' }, { connectorId: 1, status: 'Available' }, { connectorId: 2, status: 'Faulted' }, { connectorId: 3, status: null },
      ],
      evseConnectors: [],
      occupiedSlotIds: [1],
      observedAt: '2027-01-01T10:05:00.000Z',
    });
  });
  it('reads 2.0.1 EVSE connectors and the EVSEs with an Active session, and ignores 1.6 rows', async () => {
    await db.pool.query(`INSERT INTO station.station (station_id, protocol_version) VALUES ('FACT-201', '2.0.1')`);
    await db.pool.query(
      `INSERT INTO station.evse_connector (station_id, evse_id, connector_id, status, status_at) VALUES
         ('FACT-201', 1, 1, 'Available', '2027-01-01T11:00:00Z'), ('FACT-201', 1, 2, 'Occupied', '2027-01-01T11:02:00Z'), ('FACT-201', 2, 1, 'Unavailable', '2027-01-01T11:01:00Z')`,
    );
    await db.pool.query(`INSERT INTO station.connector (station_id, connector_id, status) VALUES ('FACT-201', 7, 'Available')`);
    await session201('FACT-201', 1, 'tx-a', 'Active');
    await session201('FACT-201', 1, 'tx-b', 'Active'); // two sessions on one EVSE still occupy one slot
    await session201('FACT-201', 2, 'tx-c', 'Completed');
    const facts = await repo.getCapacityFacts('FACT-201');
    expect(facts).toMatchObject({
      protocolVersion: '2.0.1', connectors: [], occupiedSlotIds: [1], observedAt: '2027-01-01T11:02:00.000Z',
      evseConnectors: [{ evseId: 1, connectorId: 1, status: 'Available' }, { evseId: 1, connectorId: 2, status: 'Occupied' }, { evseId: 2, connectorId: 1, status: 'Unavailable' }],
    });
  });
});

describe('capability discovery end to end through the gateway (ADR 0009 D9)', () => {
  let db: TestDatabase;
  let control: Awaited<ReturnType<typeof startControl>>;
  let gw: Awaited<ReturnType<typeof startGateway>>;
  let op: ReturnType<typeof operator>;
  const logs: string[] = [];
  let n = 0;
  const BOOT_16 = { chargePointVendor: 'ACME', chargePointModel: 'Z1' };
  const BOOT_201 = { reason: 'PowerUp', chargingStation: { vendorName: 'ACME', model: 'Z2' } };
  const ok16 = { configurationKey: [{ key: 'SupportedFeatureProfiles', readonly: true, value: 'Core,Reservation' }, { key: 'ReserveConnectorZeroSupported', readonly: true, value: 'true' }] };
  const var201 = (v: string, value: string) => ({ attributeStatus: 'Accepted', component: { name: 'ReservationCtrlr' }, variable: { name: v }, attributeValue: value });
  const ok201 = { getVariableResult: [var201('Available', 'true'), var201('Enabled', 'true'), var201('NonEvseSpecific', 'true')] };

  beforeAll(async () => {
    db = await createTestDatabase();
    const sink = new Writable({ write: (c: Buffer, _e, cb) => void (logs.push(c.toString()), cb()) });
    const logger = createLogger('test', 'trace', sink);
    control = await startControl(db.pool, { logger });
    gw = await startGateway(control.url, { reservationProbeTimeoutMs: 400 }, { logger, probe: true });
    op = operator(control.url);
  });
  afterAll(async () => {
    await gw.server.stop();
    await control.app.close();
    await db.drop();
  });

  async function connect(protocol: 'ocpp1.6' | 'ocpp2.0.1', registrationStatus?: string) {
    const stationId = `PROBE-${++n}`;
    const { password } = await op.createStation(stationId, registrationStatus);
    const c = await TestCharger.connect(gw.port, stationId, password, { protocols: [protocol] });
    return { stationId, c, password };
  }
  const status = async (stationId: string) => (await (await op.call('GET', `/api/v1/stations/${stationId}/reservation-capacity`)).json()) as {
    capability: Record<string, unknown>;
    capacity: Record<string, unknown>;
  };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('OCPP 1.6: sends GetConfiguration only after the boot reply, and records what the station answers', async () => {
    const { stationId, c } = await connect('ocpp1.6');
    const boot = await c.call('BootNotification', BOOT_16);
    expect(boot[0]).toBe(3);
    expect(boot[2]).toMatchObject({ status: 'Accepted' });
    const probe = await c.next();
    expect(probe.slice(0, 1)).toEqual([2]);
    expect(probe[2]).toBe('GetConfiguration');
    expect(probe[3]).toEqual({ key: ['SupportedFeatureProfiles', 'ReserveConnectorZeroSupported'] });
    c.respond(probe[1] as string, ok16);
    await expect.poll(async () => (await status(stationId)).capability['support'], { timeout: 5_000, interval: 50 }).toBe('Supported');
    expect((await status(stationId)).capability).toMatchObject({ enabled: null, ocppVersion: '1.6', lastProbeOutcome: 'Observed', evidence: { reservationProfile: 'listed', connectorZero: 'true' } });
    c.close();
  });

  it('OCPP 2.0.1: sends GetVariables for ReservationCtrlr, and records the answer', async () => {
    const { stationId, c } = await connect('ocpp2.0.1');
    expect((await c.call('BootNotification', BOOT_201))[2]).toMatchObject({ status: 'Accepted' });
    const probe = await c.next();
    expect(probe[2]).toBe('GetVariables');
    expect((probe[3] as { getVariableData: Array<{ variable: { name: string } }> }).getVariableData.map((v) => v.variable.name)).toEqual(['Available', 'Enabled', 'NonEvseSpecific']);
    c.respond(probe[1] as string, ok201);
    await expect.poll(async () => (await status(stationId)).capability['support'], { timeout: 5_000, interval: 50 }).toBe('Supported');
    expect((await status(stationId)).capability).toMatchObject({ enabled: true, ocppVersion: '2.0.1' });
    c.close();
  });

  it('a supported but disabled 2.0.1 controller is not reported as unsupported', async () => {
    const { stationId, c } = await connect('ocpp2.0.1');
    await c.call('BootNotification', BOOT_201);
    const probe = await c.next();
    c.respond(probe[1] as string, { getVariableResult: [var201('Available', 'true'), var201('Enabled', 'false'), var201('NonEvseSpecific', 'true')] });
    await expect.poll(async () => (await status(stationId)).capability['enabled'], { timeout: 5_000, interval: 50 }).toBe(false);
    expect((await status(stationId)).capability).toMatchObject({ support: 'Supported', enabled: false });
    c.close();
  });

  it('does not probe a station whose boot was Pending or Rejected', async () => {
    for (const registrationStatus of ['Pending', 'Rejected']) {
      const { stationId, c } = await connect('ocpp1.6', registrationStatus);
      const boot = await c.call('BootNotification', BOOT_16);
      expect(boot[2]).toMatchObject({ status: registrationStatus });
      await sleep(300);
      expect(c.serverCalls()).toBe(0);
      expect((await status(stationId)).capability).toMatchObject({ support: 'Unknown', lastProbeOutcome: null });
      c.close();
    }
  });

  it('a silent station is reported as a timed-out probe, stays Unknown, and the boot answer was never affected', async () => {
    const { stationId, c } = await connect('ocpp1.6');
    expect((await c.call('BootNotification', BOOT_16))[2]).toMatchObject({ status: 'Accepted' });
    await c.next(); // the probe CALL, never answered
    await expect.poll(async () => (await status(stationId)).capability['lastProbeOutcome'], { timeout: 5_000, interval: 50 }).toBe('Failed');
    expect((await status(stationId)).capability).toMatchObject({ support: 'Unknown', observedAt: null, lastProbeFailure: 'timeout' });
    // The station is still served normally.
    expect((await c.call('Heartbeat', {}))[0]).toBe(3);
    c.close();
  });

  it('a CALLERROR from the station is a failed probe, and a later successful probe on the next boot replaces it', async () => {
    const { stationId, c } = await connect('ocpp1.6');
    await c.call('BootNotification', BOOT_16);
    const probe = await c.next();
    c.respondError(probe[1] as string, 'NotImplemented', 'no');
    await expect.poll(async () => (await status(stationId)).capability['lastProbeFailure'], { timeout: 5_000, interval: 50 }).toBe('call_error');
    // The station reboots (a new boot on the same connection is probed again, even without a reconnect).
    await c.call('BootNotification', BOOT_16, 'boot-2');
    const again = await c.next();
    c.respond(again[1] as string, ok16);
    await expect.poll(async () => (await status(stationId)).capability['support'], { timeout: 5_000, interval: 50 }).toBe('Supported');
    expect((await status(stationId)).capability).toMatchObject({ lastProbeOutcome: 'Observed', lastProbeFailure: null });
    c.close();
  });

  it('a probe that was cut off by a reconnect does not overwrite what the new connection reported', async () => {
    const first = await connect('ocpp1.6');
    await first.c.call('BootNotification', BOOT_16);
    await first.c.next(); // probe on connection 1, left unanswered
    const second = await TestCharger.connect(gw.port, first.stationId, first.password, { protocols: ['ocpp1.6'] });
    await second.call('BootNotification', BOOT_16);
    const probe = await second.next();
    second.respond(probe[1] as string, ok16);
    await expect.poll(async () => (await status(first.stationId)).capability['support'], { timeout: 5_000, interval: 50 }).toBe('Supported');
    await first.c.closed; // superseded by the gateway
    await sleep(300); // the cut-off probe reports connection_lost
    expect((await status(first.stationId)).capability).toMatchObject({ support: 'Supported', lastProbeOutcome: 'Observed' });
    const rows = (await db.pool.query(`SELECT outcome, failure, applied FROM station.capability_probe_event WHERE station_id = $1 ORDER BY id`, [first.stationId])).rows;
    expect(rows).toContainEqual({ outcome: 'Failed', failure: 'connection_lost', applied: false });
    expect(rows).toContainEqual({ outcome: 'Observed', failure: null, applied: true });
    second.close();
  });

  it('never stores or logs the station text, and reads the probe payloads only as fixed words', async () => {
    const { stationId, c } = await connect('ocpp1.6');
    await c.call('BootNotification', BOOT_16);
    const probe = await c.next();
    c.respond(probe[1] as string, { configurationKey: [{ key: 'SupportedFeatureProfiles', readonly: true, value: 'Core,Reservation,STATIONSECRET' }, { key: 'ReserveConnectorZeroSupported', readonly: true, value: 'true' }] });
    await expect.poll(async () => (await status(stationId)).capability['support'], { timeout: 5_000, interval: 50 }).toBe('Supported');
    const rows = JSON.stringify((await db.pool.query('SELECT * FROM station.capability_probe_event WHERE station_id = $1', [stationId])).rows);
    expect(rows).not.toContain('STATIONSECRET');
    expect(logs.join('')).not.toContain('STATIONSECRET');
    c.close();
  });

  describe('operator view of capacity', () => {
    it('lists slots and labels them last_known when the station is not online', async () => {
      const { stationId, c } = await connect('ocpp1.6');
      await c.call('BootNotification', BOOT_16);
      const probe = await c.next();
      c.respond(probe[1] as string, ok16);
      // StatusNotification is asynchronous (through the queue, which these tests do not run): seed the rows it would write.
      await db.pool.query(
        `INSERT INTO station.connector (station_id, connector_id, status, status_at) VALUES
           ($1, 0, 'Available', '2027-01-01T10:00:00Z'), ($1, 1, 'Available', '2027-01-01T10:01:00Z'),
           ($1, 2, 'Faulted', '2027-01-01T10:02:00Z'), ($1, 3, 'Available', '2027-01-01T10:03:00Z')
         ON CONFLICT (station_id, connector_id) DO UPDATE SET status = EXCLUDED.status, status_at = EXCLUDED.status_at`,
        [stationId],
      );
      const live = await status(stationId);
      expect(live.capacity).toEqual({ discovered: 3, usable: 2, occupied: 0, reserved: 0, remaining: 2, overbooked: false, observedAt: '2027-01-01T10:03:00.000Z', basis: 'live' });
      await db.pool.query(`UPDATE station.station SET last_seen_at = now() - interval '1 day' WHERE station_id = $1`, [stationId]);
      expect((await status(stationId)).capacity).toMatchObject({ basis: 'last_known', remaining: 2 });
      c.close();
    });
    it('answers 404 for an unknown station and requires the operator token', async () => {
      expect((await op.call('GET', '/api/v1/stations/NO-SUCH/reservation-capacity')).status).toBe(404);
      expect((await fetch(`${control.url}/api/v1/stations/X/reservation-capacity`)).status).toBe(401);
    });
    it('rejects a report without the internal token with 401, a malformed one with 400, and an unknown station with 404', async () => {
      const post = (path: string, body: unknown, token?: string) =>
        fetch(`${control.url}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
          body: JSON.stringify(body),
        });
      const valid = observed({ connectionId: CONN_A });
      expect((await post('/internal/stations/X/reservation-capability', valid)).status).toBe(401);
      expect((await post('/internal/stations/X/reservation-capability', { connectionId: 'nope' }, INTERNAL_TOKEN)).status).toBe(400);
      expect((await post('/internal/stations/X/reservation-capability', valid, INTERNAL_TOKEN)).status).toBe(404);
      const tooMuchEvidence = { ...valid, result: { outcome: 'Observed', observation: { support: 'Supported', enabled: null, evidence: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, 'v'])) } } };
      expect((await post('/internal/stations/X/reservation-capability', tooMuchEvidence, INTERNAL_TOKEN)).status).toBe(400);
    });
  });
});
