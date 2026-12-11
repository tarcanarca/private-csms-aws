import type { DriverView, IdTagView, TransactionEventStartedRequest } from '@csms/contracts';
import {
  ConflictingEventError,
  EMPTY_STREAM,
  type MeterSample,
  type NewSession201,
  type ReservationStartObserved,
  type OutboxEvent,
  type SessionStartObserved,
  type Session201,
  type StoredStop,
  type StoredTransactionEvent,
  type StreamState,
  type TransactionEventRepository,
  type TransactionEventTx,
} from '@csms/domain-sessions';
import { IdTagHasher, type AccessRepository } from '@csms/domain-access';
import { INITIAL_STATE, type ReservationRepository, type StoredReservation } from '@csms/domain-reservations';
import { describe, expect, it } from 'vitest';
import { AccessService } from './access-service.js';
import { ingestTransactionEvent, transactionEventHash, TransactionEventService } from './transaction-event-service.js';

interface State {
  streams: Map<string, StreamState>;
  events: Map<string, { e: StoredTransactionEvent; hash: string }>;
  sessions: Map<string, Session201 & { state: 'Active' | 'Completed'; stop: StoredStop | null; chargingState: string | null; idTagHint: string | null }>;
  samples: Map<string, Set<string>>;
  outbox: OutboxEvent[];
  started: SessionStartObserved[];
  ended: Array<{ stationId: string; sessionId: string }>;
}

/** In-memory repository (rule P1). A failed unit of work leaves the state untouched, like ROLLBACK. */
class FakeRepo implements TransactionEventRepository {
  state: State = { streams: new Map(), events: new Map(), sessions: new Map(), samples: new Map(), outbox: [], started: [], ended: [] };
  failCommit = false;
  /** Calls that reached the transaction, in order (ADR 0009 D14). */
  calls: string[] = [];
  reservationStarts: ReservationStartObserved[] = [];
  private n = 0;

  async withTransaction<T>(work: (tx: TransactionEventTx) => Promise<T>): Promise<T> {
    const s: State = structuredClone(this.state);
    const key = (a: string, b: string) => `${a}|${b}`;
    const tx: TransactionEventTx = {
      lockStationForSessionStart: async (st) => void this.calls.push(`lockStation:${st}`),
      observeReservationStart: async (o) => (
        this.calls.push('observeReservation'),
        this.reservationStarts.push(o),
        { outcome: 'none' as const, reason: 'no_reservation', anomaly: false }
      ),
      lockStream: async (st, t) => {
        this.calls.push('lockStream');
        if (!s.streams.has(key(st, t))) s.streams.set(key(st, t), EMPTY_STREAM);
        return { ...s.streams.get(key(st, t))! };
      },
      findEventHash: async (st, t, seq) => s.events.get(`${key(st, t)}|${seq}`)?.hash ?? null,
      insertEvent: async (e) => {
        const k = `${key(e.stationId, e.transactionId)}|${e.data.seqNo}`;
        if (s.events.has(k)) throw new Error('duplicate key');
        s.events.set(k, { e: { seqNo: e.data.seqNo, data: e.data, applied: false }, hash: e.payloadHash });
      },
      listUnappliedEvents: async (st, t) =>
        [...s.events.entries()].filter(([k, v]) => k.startsWith(`${key(st, t)}|`) && !v.e.applied).map(([, v]) => ({ ...v.e })),
      markApplied: async (st, t, seqNos) => {
        for (const q of seqNos) s.events.get(`${key(st, t)}|${q}`)!.e.applied = true;
      },
      updateStream: async (st, t, stream) => void s.streams.set(key(st, t), stream),
      createSession201: async (n: NewSession201) => {
        const id = `00000000-0000-4000-8000-${String(++this.n).padStart(12, '0')}`;
        const rec = {
          id, transactionId: n.transactionId, stationId: n.stationId, evseId: n.evseId, connectorId: n.connectorId,
          authorizationStatus: n.authorizationStatus, startedAt: n.startedAt, meterStartWh: n.meterStartWh,
          state: 'Active' as const, stop: null, chargingState: n.chargingState, idTagHint: n.idTagHint,
        };
        s.sessions.set(id, rec);
        return rec;
      },
      getSession201: async (id) => s.sessions.get(id) ?? null,
      setChargingState: async (id, c) => void (s.sessions.get(id)!.chargingState = c),
      insertMeterSamples: async (id, samples: readonly MeterSample[]) => {
        const set = s.samples.get(id) ?? new Set<string>();
        const before = set.size;
        for (const m of samples) set.add(m.fingerprint);
        s.samples.set(id, set);
        return set.size - before;
      },
      completeSession201: async (id, stop) => {
        const x = s.sessions.get(id)!;
        if (x.state !== 'Active') return false;
        Object.assign(x, { state: 'Completed', stop });
        return true;
      },
      appendOutbox: async (e) => void s.outbox.push(e),
      observeSessionStarted: async (o) => void s.started.push(o),
      observeSessionEnded: async (o) => void s.ended.push(o),
    };
    const result = await work(tx);
    if (this.failCommit) throw new Error('Failed to commit');
    this.state = s;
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

const started = (over: Partial<TransactionEventStartedRequest> = {}): TransactionEventStartedRequest => ({
  stationId: 'CP1', ocppVersion: '2.0.1', connectionId: '11111111-1111-4111-8111-111111111111', ocppMessageId: 'm1',
  receivedAt: '2026-12-04T10:00:01.000Z', eventType: 'Started', transactionId: 'tx-1', seqNo: 0,
  timestamp: '2026-12-04T10:00:00Z', triggerReason: 'Authorized', evseId: 1, connectorId: 1, chargingState: 'EVConnected',
  idToken: { idToken: 'rawtag1', type: 'ISO14443' },
  meterValue: [{ timestamp: '2026-12-04T10:00:00Z', sampledValue: [{ value: '1000', context: 'Transaction.Begin', unit: 'Wh' }] }],
  ...over,
});

function setup(accepted = true) {
  const repo = new FakeRepo();
  return { repo, service: new TransactionEventService(repo, new AccessService(accessRepo(accepted), new IdTagHasher('p'.repeat(32)))) };
}

describe('TransactionEventService.started (in-memory repository)', () => {
  it('creates one 2.0.1 session with the authorization status and a SessionStarted outbox row', async () => {
    const { repo, service } = setup();
    expect(await service.started(started())).toEqual({ authorizationStatus: 'Accepted' });
    const [s] = [...repo.state.sessions.values()];
    expect(s).toMatchObject({ transactionId: 'tx-1', evseId: 1, connectorId: 1, meterStartWh: 1000, idTagHint: '****TAG1', state: 'Active', chargingState: 'EVConnected' });
    expect(repo.state.outbox.map((o) => o.eventType)).toEqual(['SessionStarted']);
    expect(repo.state.outbox[0]!.payload).toMatchObject({ ocppVersion: '2.0.1', transactionId: 'tx-1', authorizationStatus: 'Accepted' });
    expect(JSON.stringify(repo.state)).not.toContain('rawtag1');
    expect(repo.state.samples.get(s!.id)?.size).toBe(1);
  });

  it('returns the stored status for a resend and creates nothing new', async () => {
    const { repo, service } = setup();
    await service.started(started());
    expect(await service.started(started({ ocppMessageId: 'm2', connectionId: '22222222-2222-4222-8222-222222222222', receivedAt: '2026-12-04T10:00:09.000Z' }))).toEqual({
      authorizationStatus: 'Accepted',
    });
    expect(repo.state.sessions.size).toBe(1);
    expect(repo.state.outbox).toHaveLength(1);
  });

  it('records a session without authorization when no idToken is sent, and Invalid for an unknown tag', async () => {
    const a = setup();
    expect(await a.service.started(started({ idToken: undefined }))).toEqual({ authorizationStatus: null });
    expect([...a.repo.state.sessions.values()][0]).toMatchObject({ authorizationStatus: null, idTagHint: null });
    const b = setup(false);
    expect(await b.service.started(started())).toEqual({ authorizationStatus: 'Invalid' });
    expect(b.repo.state.sessions.size).toBe(1);
  });

  it('refuses the same seqNo with a different payload or token (422 conflict)', async () => {
    const { service } = setup();
    await service.started(started());
    await expect(service.started(started({ timestamp: '2026-12-04T10:00:05Z' }))).rejects.toBeInstanceOf(ConflictingEventError);
    await expect(service.started(started({ idToken: { idToken: 'other', type: 'ISO14443' } }))).rejects.toBeInstanceOf(ConflictingEventError);
    await expect(service.started(started({ seqNo: 3 }))).rejects.toBeInstanceOf(ConflictingEventError);
  });

  it('stores nothing when COMMIT fails', async () => {
    const { repo, service } = setup();
    repo.failCommit = true;
    await expect(service.started(started())).rejects.toThrow('Failed to commit');
    expect(repo.state.sessions.size).toBe(0);
    expect(repo.state.events.size).toBe(0);
    expect(repo.state.outbox).toHaveLength(0);
  });

  it('applies events buffered before Started (stream shared with the async path)', async () => {
    const { repo, service } = setup();
    const updated = { eventType: 'Updated' as const, seqNo: 1, timestamp: '2026-12-04T10:05:00Z', triggerReason: 'MeterValuePeriodic', chargingState: 'Charging',
      meterValue: [{ timestamp: '2026-12-04T10:05:00Z', sampledValue: [{ value: '1500', unit: 'Wh' }] }] };
    const r = await repo.withTransaction((tx) =>
      ingestTransactionEvent(tx, { stationId: 'CP1', transactionId: 'tx-1', data: updated, payloadHash: transactionEventHash(updated), receivedAt: '2026-12-04T10:05:01.000Z' }),
    );
    expect(r.outcome).toBe('buffered');
    await service.started(started());
    const [s] = [...repo.state.sessions.values()];
    expect(s!.chargingState).toBe('Charging');
    expect(repo.state.samples.get(s!.id)?.size).toBe(2);
    expect([...repo.state.streams.values()][0]).toMatchObject({ baseSeqNo: 0, nextSeqNo: 2, endedSeqNo: null });
  });
  it('offers the new session with remoteStartId and EVSE to remote commands, once', async () => {
    const { repo, service } = setup();
    await service.started(started({ remoteStartId: 42 }));
    await service.started(started({ remoteStartId: 42, ocppMessageId: 'm2' }));
    expect(repo.state.started).toHaveLength(1);
    expect(repo.state.started[0]).toMatchObject({ stationId: 'CP1', protocol: '2.0.1', evseId: 1, connectorId: 1, remoteStartId: 42 });
    expect(repo.state.started[0]!.idTagHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(repo.state.started)).not.toContain('rawtag1');
  });
  it('offers the ended session to remote commands when Ended is applied', async () => {
    const { repo, service } = setup();
    await service.started(started());
    const ended = { eventType: 'Ended' as const, seqNo: 1, timestamp: '2026-12-04T10:30:00Z', triggerReason: 'EVDeparted', stoppedReason: 'Local' };
    await repo.withTransaction((tx) =>
      ingestTransactionEvent(tx, { stationId: 'CP1', transactionId: 'tx-1', data: ended, payloadHash: transactionEventHash(ended), receivedAt: '2026-12-04T10:30:01.000Z' }),
    );
    const [s] = [...repo.state.sessions.values()];
    expect(repo.state.ended).toEqual([{ stationId: 'CP1', sessionId: s!.id }]);
  });
});

describe('TransactionEventService.started group token (ADR 0009 D6)', () => {
  const DRIVER = '0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d';
  const TOKEN = '4A6B8C7D8E9F0A1B2C3D';
  const reservation = (over: Partial<StoredReservation> = {}): StoredReservation => ({
    id: 'r1', requestIdempotencyKey: 'k', stationId: 'CP1', driverId: DRIVER, driverGroupToken: TOKEN, wireReservationId: 1, state: INITIAL_STATE,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(), availabilityBasis: 'live', availabilityObservedAt: null, lastChargerStatus: null,
    consumedSessionId: null, rowVersion: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...over,
  });
  function withReservations(rows: StoredReservation[], accepted = true) {
    const reservations = { withTransaction: async (work: (tx: unknown) => unknown) => work({ listOpenForDriver: async () => rows }) } as unknown as ReservationRepository;
    const repo = new FakeRepo();
    return { repo, service: new TransactionEventService(repo, new AccessService(accessRepo(accepted), new IdTagHasher('p'.repeat(32)), { reservations })) };
  }

  it('answers with the driver group token when the started tag has a usable reservation at the station', async () => {
    expect(await withReservations([reservation()]).service.started(started())).toEqual({ authorizationStatus: 'Accepted', driverGroupToken: TOKEN });
  });
  it('answers exactly as before without a reservation, at another station, for a refused tag, or without an idToken', async () => {
    expect(await withReservations([]).service.started(started())).toEqual({ authorizationStatus: 'Accepted' });
    expect(await withReservations([reservation({ stationId: 'CP2' })]).service.started(started())).toEqual({ authorizationStatus: 'Accepted' });
    expect(await withReservations([reservation()], false).service.started(started())).toEqual({ authorizationStatus: 'Invalid' });
    const tokenless = started();
    delete tokenless.idToken;
    expect(await withReservations([reservation()]).service.started(tokenless)).toEqual({ authorizationStatus: null });
  });
  it('a resend answers the same way and creates nothing new', async () => {
    const { repo, service } = withReservations([reservation()]);
    const first = await service.started(started());
    expect(await service.started(started({ ocppMessageId: 'm2' }))).toEqual(first);
    expect(repo.state.sessions.size).toBe(1);
  });
  it('reads the reservation after the session transaction, so a failed commit never costs a lookup', async () => {
    let lookups = 0;
    const reservations = { withTransaction: async (work: (tx: unknown) => unknown) => work({ listOpenForDriver: async () => (lookups++, [reservation()]) }) } as unknown as ReservationRepository;
    const repo = new FakeRepo();
    repo.failCommit = true;
    const service = new TransactionEventService(repo, new AccessService(accessRepo(true), new IdTagHasher('p'.repeat(32)), { reservations }));
    await expect(service.started(started())).rejects.toThrow('Failed to commit');
    expect(lookups).toBe(0);
  });
});

describe('TransactionEventService.started consumes a reservation (ADR 0009 D13, D14)', () => {
  const DRIVER = '0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d';
  const CONNECTION = '11111111-1111-4111-8111-111111111111';
  it('takes the station lock before the transaction stream, then offers the new session to reservations', async () => {
    const { repo, service } = setup();
    await service.started(started({ reservationId: 9 }));
    expect(repo.calls.slice(0, 2)).toEqual(['lockStation:CP1', 'lockStream']);
    expect(repo.calls).toContain('observeReservation');
    expect(repo.reservationStarts).toEqual([
      expect.objectContaining({ stationId: 'CP1', driverId: DRIVER, evidenceConnectionId: null, wireReservationId: 9 }),
    ]);
  });
  it('a token that was named is never second-guessed by evidence: no evidence connection, and no driver when it was refused', async () => {
    const refused = setup(false);
    await refused.service.started(started());
    expect(refused.repo.reservationStarts[0]).toMatchObject({ driverId: null, evidenceConnectionId: null });
  });
  it('a start without an idToken offers its connection, so an earlier Authorize there can identify the driver', async () => {
    const { repo, service } = setup();
    const tokenless = started();
    delete tokenless.idToken;
    await service.started(tokenless);
    expect(repo.reservationStarts[0]).toMatchObject({ driverId: null, evidenceConnectionId: CONNECTION, wireReservationId: null });
  });
  it('a resend offers nothing again', async () => {
    const { repo, service } = setup();
    await service.started(started());
    await service.started(started({ ocppMessageId: 'm2' }));
    expect(repo.reservationStarts).toHaveLength(1);
  });
});
