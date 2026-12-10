import type { AuthorizeRequest, DriverView, IdTagView } from '@csms/contracts';
import {
  IdTagHasher,
  type AccessRepository,
  type AuthorizationEvidenceRepository,
  type NewAuthorizationEvidence,
  type StoredAuthorizationEvidence,
  type TagForAuthorization,
} from '@csms/domain-access';
import { INITIAL_STATE, type ReservationRepository, type ReservationState, type StoredReservation } from '@csms/domain-reservations';
import { describe, expect, it, vi } from 'vitest';
import { AccessService } from './access-service.js';

const CONN = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2027-01-01T10:00:00Z');
const DRIVER = { driverId: '0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d', driverGroupToken: '4A6B8C7D8E9F0A1B2C3D' };
const request = (over: Partial<AuthorizeRequest> = {}): AuthorizeRequest => ({
  stationId: 'CP1', ocppVersion: '1.6', connectionId: CONN, ocppMessageId: 'm1', idTag: 'TAG', ...over,
});
function memoryEvidence(failWith?: Error) {
  const rows: StoredAuthorizationEvidence[] = [];
  const repo: AuthorizationEvidenceRepository = {
    async record(e: NewAuthorizationEvidence) {
      if (failWith) throw failWith;
      const existing = rows.find((r) => r.stationId === e.stationId && r.connectionId === e.connectionId && r.ocppMessageId === e.ocppMessageId);
      if (existing) return { evidence: existing, created: false };
      const row = { ...e, id: `ev${rows.length + 1}`, consumedAt: null, consumedSessionId: null, invalidatedAt: null };
      rows.push(row);
      return { evidence: row, created: true };
    },
    listOpen: async () => rows,
    consume: async () => false,
    invalidateForConnection: async (stationId, connectionId, now) => {
      let n = 0;
      for (const r of rows) if (r.stationId === stationId && r.connectionId === connectionId && r.invalidatedAt === null) { r.invalidatedAt = now; n++; }
      return n;
    },
  };
  return { rows, repo };
}
function setup(tag: TagForAuthorization | null, evidence?: AuthorizationEvidenceRepository) {
  const findTagForAuthorization = vi.fn(async () => tag);
  const repo: AccessRepository = {
    findTagForAuthorization,
    createDriver: async () => ({}) as DriverView,
    getDriver: async () => null,
    listDrivers: async () => [],
    setDriverActive: async () => ({}) as DriverView,
    enrolTag: async () => ({}) as IdTagView,
    listTags: async () => [],
    setTagBlocked: async () => ({}) as IdTagView,
  };
  return {
    findTagForAuthorization,
    service: new AccessService(repo, new IdTagHasher('p'.repeat(32)), { ...(evidence && { evidence }), evidenceWindowMs: 300_000, clock: () => NOW }),
  };
}
const ok: TagForAuthorization = { blocked: false, driverActive: true, ...DRIVER };

// ADR 0007 R4: RFID-like 2.0.1 token types share the 1.6 tag table; every other type is Invalid without a lookup.
describe('AccessService token types (ADR 0007 R4)', () => {
  it('looks up 1.6 tags (no type) and RFID-like 2.0.1 types', async () => {
    for (const idTokenType of [undefined, 'ISO14443', 'ISO15693', 'Local', 'Central'] as const) {
      const { service, findTagForAuthorization } = setup(ok);
      expect(await service.authorize(request({ ...(idTokenType && { idTokenType }) }))).toEqual({ status: 'Accepted' });
      expect(findTagForAuthorization).toHaveBeenCalledOnce();
    }
  });
  it('answers Invalid for other 2.0.1 types without a lookup', async () => {
    for (const idTokenType of ['NoAuthorization', 'KeyCode', 'eMAID', 'MacAddress'] as const) {
      const { service, findTagForAuthorization } = setup(ok);
      expect(await service.authorize(request({ idTokenType }))).toEqual({ status: 'Invalid' });
      expect(findTagForAuthorization).not.toHaveBeenCalled();
    }
  });
  it('applies the same rule in resolveTag and still returns the hash and hint', async () => {
    const { service, findTagForAuthorization } = setup(ok);
    const r = await service.resolveTag('abcdTAG1', 'KeyCode');
    expect(r).toMatchObject({ status: 'Invalid', hint: '****TAG1' });
    expect(r.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(findTagForAuthorization).not.toHaveBeenCalled();
    expect((await service.resolveTag('abcdTAG1', 'ISO14443')).status).toBe('Accepted');
  });
  it('hashes the same tag identically for 1.6 and 2.0.1, case-insensitively', async () => {
    const { service } = setup(ok);
    expect((await service.resolveTag('demotag001')).hash).toBe((await service.resolveTag('DEMOTAG001', 'ISO14443')).hash);
  });
});

describe('resolveTag identity (ADR 0009 D5)', () => {
  it('returns the driver and group token of an enrolled tag, even a blocked one, and nothing for an unknown tag', async () => {
    expect((await setup(ok).service.resolveTag('TAG')).driver).toEqual({ id: DRIVER.driverId, groupToken: DRIVER.driverGroupToken });
    const blocked = await setup({ ...ok, blocked: true }).service.resolveTag('TAG');
    expect(blocked).toMatchObject({ status: 'Invalid', driver: { id: DRIVER.driverId } });
    expect((await setup(null).service.resolveTag('TAG')).driver).toBeNull();
  });
  it('returns no driver for a token type that is not looked up', async () => {
    expect((await setup(ok).service.resolveTag('TAG', 'KeyCode')).driver).toBeNull();
  });
});

describe('Authorize evidence (ADR 0009 D7)', () => {
  const v201 = (over: Partial<AuthorizeRequest> = {}) => request({ ocppVersion: '2.0.1', idTokenType: 'ISO14443', ...over });

  it('stores one row for an accepted 2.0.1 authorization: driver, token snapshot and a five minute window, no raw tag', async () => {
    const { repo, rows } = memoryEvidence();
    const { service } = setup(ok, repo);
    expect(await service.authorize(v201({ idTag: 'SECRETRAWTAG' }))).toEqual({ status: 'Accepted' });
    expect(rows).toEqual([
      {
        id: 'ev1', stationId: 'CP1', connectionId: CONN, ocppMessageId: 'm1', ...DRIVER,
        authorizedAt: NOW.toISOString(), expiresAt: '2027-01-01T10:05:00.000Z',
        consumedAt: null, consumedSessionId: null, invalidatedAt: null,
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain('SECRETRAWTAG');
  });
  it('a resend of the same message stores nothing new and gives the same answer', async () => {
    const { repo, rows } = memoryEvidence();
    const { service } = setup(ok, repo);
    const first = await service.authorize(v201());
    expect(await service.authorize(v201())).toEqual(first);
    expect(rows).toHaveLength(1);
  });
  it('stores nothing for OCPP 1.6, which always sends the idTag in StartTransaction', async () => {
    const { repo, rows } = memoryEvidence();
    expect(await setup(ok, repo).service.authorize(request())).toEqual({ status: 'Accepted' });
    expect(rows).toEqual([]);
  });
  it('stores nothing unless the tag was accepted: unknown, blocked, deactivated driver, token type not looked up', async () => {
    for (const [tag, over] of [
      [null, {}],
      [{ ...ok, blocked: true }, {}],
      [{ ...ok, driverActive: false }, {}],
      [ok, { idTokenType: 'KeyCode' as const }],
    ] as const) {
      const { repo, rows } = memoryEvidence();
      expect((await setup(tag, repo).service.authorize(v201(over))).status).toBe('Invalid');
      expect(rows).toEqual([]);
    }
  });
  it('fails the call, and does not answer Accepted, when the evidence cannot be stored', async () => {
    const { repo } = memoryEvidence(new Error('database down'));
    await expect(setup(ok, repo).service.authorize(v201())).rejects.toThrow('database down');
  });
  it('is a pure read when no evidence store is configured', async () => {
    expect(await setup(ok).service.authorize(v201())).toEqual({ status: 'Accepted' });
  });
  it('closes the evidence of a connection and leaves other connections alone', async () => {
    const { repo, rows } = memoryEvidence();
    const { service } = setup(ok, repo);
    await service.authorize(v201());
    await service.authorize(v201({ connectionId: '22222222-2222-4222-8222-222222222222', ocppMessageId: 'm2' }));
    expect(await service.invalidateEvidence('CP1', CONN)).toBe(1);
    expect(rows.map((r) => r.invalidatedAt !== null)).toEqual([true, false]);
    expect(await setup(ok).service.invalidateEvidence('CP1', CONN)).toBe(0);
  });
});

describe('driver group token in Authorize (ADR 0009 D6)', () => {
  const held = (over: Partial<StoredReservation> = {}): StoredReservation => ({
    id: 'r1', requestIdempotencyKey: 'k', stationId: 'CP1', driverId: DRIVER.driverId, driverGroupToken: DRIVER.driverGroupToken, wireReservationId: 1,
    state: INITIAL_STATE, expiresAt: '2027-01-01T11:00:00Z', availabilityBasis: 'live', availabilityObservedAt: null, lastChargerStatus: null,
    consumedSessionId: null, rowVersion: 1, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(), ...over,
  });
  const withReservations = (rows: StoredReservation[], tag: TagForAuthorization | null = ok) => {
    const listOpenForDriver = vi.fn(async () => rows);
    const reservations = { withTransaction: async (work: (tx: unknown) => unknown) => work({ listOpenForDriver }) } as unknown as ReservationRepository;
    const repo: AccessRepository = {
      findTagForAuthorization: async () => tag, createDriver: async () => ({}) as DriverView, getDriver: async () => null, listDrivers: async () => [],
      setDriverActive: async () => ({}) as DriverView, enrolTag: async () => ({}) as IdTagView, listTags: async () => [], setTagBlocked: async () => ({}) as IdTagView,
    };
    return { listOpenForDriver, service: new AccessService(repo, new IdTagHasher('p'.repeat(32)), { reservations, clock: () => NOW }) };
  };
  const at = (state: ReservationState): StoredReservation => held({ state });

  it('adds the token for a driver with a reservation a session can still use at this station', async () => {
    for (const state of [{ lifecycle: 'Active', enforcement: 'Pending' }, { lifecycle: 'Active', enforcement: 'Confirmed' }, { lifecycle: 'Active', enforcement: 'Unknown' }] as const) {
      expect(await withReservations([at(state)]).service.authorize(request())).toEqual({ status: 'Accepted', driverGroupToken: DRIVER.driverGroupToken });
    }
  });
  it('adds nothing when there is no usable reservation here: another station, refused, cancelled, consumed, expired, or none', async () => {
    const none: StoredReservation[][] = [
      [],
      [held({ stationId: 'CP2' })],
      [at({ lifecycle: 'Active', enforcement: 'Rejected' })],
      [at({ lifecycle: 'Cancelled', enforcement: 'CancelPending' })],
      [at({ lifecycle: 'Consumed', enforcement: 'Confirmed' })],
      [held({ expiresAt: NOW.toISOString() })],
    ];
    for (const rows of none) expect(await withReservations(rows).service.authorize(request())).toEqual({ status: 'Accepted' });
  });
  it('never gives a token to a tag that is refused, and does not even look at reservations for it', async () => {
    for (const tag of [null, { ...ok, blocked: true }, { ...ok, driverActive: false }]) {
      const t = withReservations([held()], tag);
      expect(await t.service.authorize(request())).toEqual({ status: 'Invalid' });
      expect(t.listOpenForDriver).not.toHaveBeenCalled();
    }
  });
  it('does not look at reservations for a token type that is not looked up', async () => {
    const t = withReservations([held()]);
    expect(await t.service.authorize(request({ ocppVersion: '2.0.1', idTokenType: 'KeyCode' }))).toEqual({ status: 'Invalid' });
    expect(t.listOpenForDriver).not.toHaveBeenCalled();
  });
  it('without a reservation repository no decision carries a token', async () => {
    expect(await setup(ok).service.authorize(request())).toEqual({ status: 'Accepted' });
    expect(await setup(ok).service.groupTokenFor('CP1', { id: DRIVER.driverId, groupToken: DRIVER.driverGroupToken })).toBeUndefined();
  });
});
