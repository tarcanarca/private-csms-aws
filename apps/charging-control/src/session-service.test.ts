import type { DriverView, IdTagView, StartTransactionRequest } from '@csms/contracts';
import { IdTagHasher, type AccessRepository } from '@csms/domain-access';
import type {
  NewSession,
  OutboxEvent,
  ReservationStartObserved,
  ReservationStartResult,
  SessionRecord,
  SessionRepository,
  SessionStartObserved,
  SessionTx,
} from '@csms/domain-sessions';
import { INITIAL_STATE, type ReservationRepository, type StoredReservation } from '@csms/domain-reservations';
import { describe, expect, it } from 'vitest';
import { AccessService } from './access-service.js';
import { SessionService } from './session-service.js';

class FakeSessions implements SessionRepository {
  sessions: SessionRecord[] = [];
  outbox: OutboxEvent[] = [];
  observed: SessionStartObserved[] = [];
  /** Every call that reached the transaction, in order: the lock order of ADR 0009 D14 can be asserted on it. */
  calls: string[] = [];
  reservationStarts: ReservationStartObserved[] = [];
  reservationResult: ReservationStartResult = { outcome: 'none', reason: 'no_reservation', anomaly: false };
  failCommit = false;
  private nextTx = 1;
  async withTransaction<T>(work: (tx: SessionTx) => Promise<T>): Promise<T> {
    const staged: { s: SessionRecord[]; o: OutboxEvent[]; obs: SessionStartObserved[] } = { s: [], o: [], obs: [] };
    const key = (s: NewSession) => `${s.stationId}|${s.connectorId}|${s.idTagHash}|${s.startedAt}|${s.meterStartWh}`;
    const tx: SessionTx = {
      lockStationForSessionStart: async (st) => void this.calls.push(`lockStation:${st}`),
      observeReservationStart: async (o) => (this.calls.push('observeReservation'), this.reservationStarts.push(o), this.reservationResult),
      ensureConnector: async () => void this.calls.push('ensureConnector'),
      insertSessionIfAbsent: async (s) => {
        this.calls.push('insertSession');
        if ([...this.sessions, ...staged.s].some((x) => key(x) === key(s))) return null;
        const rec: SessionRecord = { ...s, id: `s${this.nextTx}`, transactionId: this.nextTx++, state: 'Active', rowVersion: 1 };
        staged.s.push(rec);
        return rec;
      },
      findByNaturalKey: async (k) => [...this.sessions, ...staged.s].find((x) => key(x as NewSession) === key(k as NewSession)) ?? null,
      appendOutbox: async (e) => void staged.o.push(e),
      observeSessionStarted: async (o) => void staged.obs.push(o),
    };
    const result = await work(tx);
    if (this.failCommit) throw new Error('Failed to commit');
    this.sessions.push(...staged.s);
    this.outbox.push(...staged.o);
    this.observed.push(...staged.obs);
    return result;
  }
}

const accessRepo = (accepted: boolean): AccessRepository => ({
  findTagForAuthorization: async () => (accepted ? { blocked: false, driverActive: true, driverId: '0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d', driverGroupToken: '4A6B8C7D8E9F0A1B2C3D' } : null),
  createDriver: async () => ({}) as DriverView,
  getDriver: async () => null,
  listDrivers: async () => [],
  setDriverActive: async () => ({}) as DriverView,
  enrolTag: async () => ({}) as IdTagView,
  listTags: async () => [],
  setTagBlocked: async () => ({}) as IdTagView,
});

const req = (over: Partial<StartTransactionRequest> = {}): StartTransactionRequest => ({
  stationId: 'CP1', ocppVersion: '1.6', connectionId: '11111111-1111-4111-8111-111111111111', ocppMessageId: 'm1',
  receivedAt: '2026-12-02T10:00:01.000Z', connectorId: 1, idTag: 'TAG', meterStartWh: 100,
  timestamp: '2026-12-02T10:00:00.000Z', ...over,
});

function setup(accepted = true) {
  const repo = new FakeSessions();
  const service = new SessionService(repo, new AccessService(accessRepo(accepted), new IdTagHasher('p'.repeat(32))));
  return { repo, service };
}

describe('SessionService.startTransaction (in-memory repository)', () => {
  it('creates a session and one SessionStarted outbox row', async () => {
    const { repo, service } = setup();
    expect(await service.startTransaction(req())).toEqual({ transactionId: 1, authorizationStatus: 'Accepted' });
    expect(repo.sessions).toHaveLength(1);
    expect(repo.outbox.map((e) => e.eventType)).toEqual(['SessionStarted']);
  });

  it('offers a new session to remote commands once, with the tag hash and no raw tag', async () => {
    const { repo, service } = setup();
    await service.startTransaction(req());
    await service.startTransaction(req({ ocppMessageId: 'm2' }));
    expect(repo.observed).toHaveLength(1);
    expect(repo.observed[0]).toMatchObject({ stationId: 'CP1', protocol: '1.6', sessionId: 's1', connectorId: 1, evseId: null, remoteStartId: null });
    expect(JSON.stringify(repo.observed)).not.toContain('"TAG"');
  });
  it('returns the same transactionId for a resend with a new message id and connection, writing nothing', async () => {
    const { repo, service } = setup();
    const first = await service.startTransaction(req());
    const again = await service.startTransaction(req({ ocppMessageId: 'm2', connectionId: '22222222-2222-4222-8222-222222222222' }));
    expect(again).toEqual(first);
    expect(repo.sessions).toHaveLength(1);
    expect(repo.outbox).toHaveLength(1);
  });

  it('creates a session flagged Invalid for an unknown tag', async () => {
    const { repo, service } = setup(false);
    expect((await service.startTransaction(req())).authorizationStatus).toBe('Invalid');
    expect(repo.sessions[0]?.authorizationStatus).toBe('Invalid');
  });

  it('a different meterStart or timestamp is a different session', async () => {
    const { repo, service } = setup();
    await service.startTransaction(req());
    await service.startTransaction(req({ meterStartWh: 101 }));
    await service.startTransaction(req({ timestamp: '2026-12-02T10:00:05.000Z' }));
    expect(repo.sessions).toHaveLength(3);
  });

  it('commit failure leaves no session and no outbox row', async () => {
    const { repo, service } = setup();
    repo.failCommit = true;
    await expect(service.startTransaction(req())).rejects.toThrow();
    expect(repo.sessions).toHaveLength(0);
    expect(repo.outbox).toHaveLength(0);
  });
});

describe('StartTransaction group token (ADR 0009 D6)', () => {
  const DRIVER = '0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d';
  const TOKEN = '4A6B8C7D8E9F0A1B2C3D';
  const reservation = (over: Partial<StoredReservation> = {}): StoredReservation => ({
    id: 'r1', requestIdempotencyKey: 'k', stationId: 'CP1', driverId: DRIVER, driverGroupToken: TOKEN, wireReservationId: 1, state: INITIAL_STATE,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(), availabilityBasis: 'live', availabilityObservedAt: null, lastChargerStatus: null,
    consumedSessionId: null, rowVersion: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...over,
  });
  const withReservation = (rows: StoredReservation[], accepted = true) => {
    const reservations = { withTransaction: async (work: (tx: unknown) => unknown) => work({ listOpenForDriver: async () => rows }) } as unknown as ReservationRepository;
    const repo = new FakeSessions();
    return { repo, service: new SessionService(repo, new AccessService(accessRepo(accepted), new IdTagHasher('p'.repeat(32)), { reservations })) };
  };

  it('answers with the driver group token when the driver has a usable reservation at the station', async () => {
    const { service } = withReservation([reservation()]);
    expect(await service.startTransaction(req())).toMatchObject({ authorizationStatus: 'Accepted', driverGroupToken: TOKEN });
  });
  it('answers exactly as before without a reservation, at another station, or for a refused tag', async () => {
    expect(Object.keys(await withReservation([]).service.startTransaction(req()))).not.toContain('driverGroupToken');
    expect(Object.keys(await withReservation([reservation({ stationId: 'CP2' })]).service.startTransaction(req()))).not.toContain('driverGroupToken');
    const refused = await withReservation([reservation()], false).service.startTransaction(req());
    expect(refused.authorizationStatus).toBe('Invalid');
    expect(Object.keys(refused)).not.toContain('driverGroupToken');
  });
  it('a resend returns the same transaction id, and the token again while the reservation is usable', async () => {
    const { service } = withReservation([reservation()]);
    const first = await service.startTransaction(req());
    expect(await service.startTransaction(req({ ocppMessageId: 'm2' }))).toEqual(first);
  });
});

describe('StartTransaction consumes a reservation (ADR 0009 D13, D14)', () => {
  const DRIVER = '0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d';
  it('takes the station lock before anything else, then offers the new session to reservations once', async () => {
    const { repo, service } = setup();
    await service.startTransaction(req({ reservationId: 42 }));
    expect(repo.calls).toEqual(['lockStation:CP1', 'ensureConnector', 'insertSession', 'observeReservation']);
    expect(repo.reservationStarts).toEqual([
      expect.objectContaining({ stationId: 'CP1', sessionId: 's1', driverId: DRIVER, evidenceConnectionId: null, wireReservationId: 42 }),
    ]);
  });
  it('names no wire reservation id when the station sent none, and no driver for a tag that was not accepted', async () => {
    const accepted = setup();
    await accepted.service.startTransaction(req());
    expect(accepted.repo.reservationStarts[0]).toMatchObject({ driverId: DRIVER, wireReservationId: null });
    const refused = setup(false);
    await refused.service.startTransaction(req());
    expect(refused.repo.reservationStarts[0]).toMatchObject({ driverId: null });
  });
  it('a resend takes the lock but offers nothing again, so nothing is consumed twice', async () => {
    const { repo, service } = setup();
    await service.startTransaction(req());
    repo.calls.length = 0;
    await service.startTransaction(req({ ocppMessageId: 'm2' }));
    expect(repo.calls).toEqual(['lockStation:CP1', 'ensureConnector', 'insertSession']);
    expect(repo.reservationStarts).toHaveLength(1);
  });
  it('a start that could not use its reservation still succeeds, and only a privacy-safe anomaly is logged', async () => {
    const warnings: Array<Record<string, unknown>> = [];
    const repo = new FakeSessions();
    repo.reservationResult = { outcome: 'none', reason: 'driver_mismatch', anomaly: true };
    const service = new SessionService(repo, new AccessService(accessRepo(true), new IdTagHasher('p'.repeat(32))), { warn: (o: Record<string, unknown>) => void warnings.push(o), info: () => undefined });
    await expect(service.startTransaction(req({ reservationId: 7 }))).resolves.toMatchObject({ authorizationStatus: 'Accepted' });
    expect(warnings).toEqual([{ stationId: 'CP1', sessionId: 's1', reason: 'driver_mismatch' }]);
    expect(JSON.stringify(warnings)).not.toContain('TAG');
    const quiet: Array<unknown> = [];
    repo.reservationResult = { outcome: 'none', reason: 'no_reservation', anomaly: false };
    const calm = new SessionService(repo, new AccessService(accessRepo(true), new IdTagHasher('p'.repeat(32))), { warn: (o: unknown) => void quiet.push(o), info: () => undefined });
    await calm.startTransaction(req({ meterStartWh: 999 }));
    expect(quiet).toEqual([]);
  });
});

describe('StartTransaction answer after it consumed the reservation (ADR 0009 D6, D13)', () => {
  it('still carries the driver group token, although the reservation is no longer usable once consumed', async () => {
    const repo = new FakeSessions();
    repo.reservationResult = { outcome: 'consumed', reservationId: 'r1', evidence: 'wireReservationId' };
    // No reservation repository at all: the token can only come from the consumption itself.
    const service = new SessionService(repo, new AccessService(accessRepo(true), new IdTagHasher('p'.repeat(32))));
    expect(await service.startTransaction(req({ reservationId: 3 }))).toMatchObject({ authorizationStatus: 'Accepted', driverGroupToken: '4A6B8C7D8E9F0A1B2C3D' });
  });
});
