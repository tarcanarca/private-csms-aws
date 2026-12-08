import type { DriverView, IdTagView, StartTransactionRequest } from '@csms/contracts';
import { IdTagHasher, type AccessRepository } from '@csms/domain-access';
import type { NewSession, OutboxEvent, SessionRecord, SessionRepository, SessionStartObserved, SessionTx } from '@csms/domain-sessions';
import { describe, expect, it } from 'vitest';
import { AccessService } from './access-service.js';
import { SessionService } from './session-service.js';

class FakeSessions implements SessionRepository {
  sessions: SessionRecord[] = [];
  outbox: OutboxEvent[] = [];
  observed: SessionStartObserved[] = [];
  failCommit = false;
  private nextTx = 1;
  async withTransaction<T>(work: (tx: SessionTx) => Promise<T>): Promise<T> {
    const staged: { s: SessionRecord[]; o: OutboxEvent[]; obs: SessionStartObserved[] } = { s: [], o: [], obs: [] };
    const key = (s: NewSession) => `${s.stationId}|${s.connectorId}|${s.idTagHash}|${s.startedAt}|${s.meterStartWh}`;
    const tx: SessionTx = {
      ensureConnector: async () => undefined,
      insertSessionIfAbsent: async (s) => {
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
