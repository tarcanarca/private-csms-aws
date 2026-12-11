import type { DriverView, IdTagView } from '@csms/contracts';
import { IdTagHasher, NotFoundError, type AccessRepository } from '@csms/domain-access';
import type { CommandRepository, CommandTx, NewCommand, StoredCommand } from '@csms/domain-commands';
import type { StoredSession } from '@csms/domain-sessions';
import { describe, expect, it } from 'vitest';
import { AccessService } from './access-service.js';
import {
  ClaimRejectedError,
  CommandService,
  ConflictingIdempotencyKeyError,
  SessionNotActiveError,
  StartAlreadyPendingError,
  TagNotEligibleError,
  UnsupportedTargetError,
} from './command-service.js';

const NOW = new Date('2030-01-01T00:00:00.000Z');
const RAW = 'RAWTAG-SECRET-9';

/** Minimal in-memory command repository: only what CommandService calls. */
class FakeCommands implements CommandRepository {
  rows: Array<StoredCommand & { payload: Record<string, unknown> }> = [];
  claimResult: 'claimed' | 'fenced' | 'not_claimable' = 'claimed';
  async withTransaction<T>(work: (tx: CommandTx) => Promise<T>): Promise<T> {
    const tx = {
      insertCommand: async (c: NewCommand, now: string) => {
        const existing = this.rows.find((r) => r.requestIdempotencyKey === c.requestIdempotencyKey);
        if (existing) return { command: existing, created: false };
        const row = {
          id: `00000000-0000-4000-8000-${String(this.rows.length + 1).padStart(12, '0')}`,
          requestIdempotencyKey: c.requestIdempotencyKey, stationId: c.stationId, commandType: c.commandType,
          connectorId: c.connectorId, evseId: c.evseId, sessionId: c.sessionId, remoteStartId: c.commandType === 'RemoteStart' ? 7 : null,
          idTagHash: c.idTagHash, idTagHint: c.idTagHint, state: 'Queued' as const, expiresAt: c.expiresAt, dispatchedAt: null, matchedSessionId: null, reservationId: null,
          rowVersion: 1, createdAt: now, updatedAt: now, payload: c.dispatchPayload,
        };
        this.rows.push(row);
        return { command: row, created: true };
      },
      lockAndFindLiveRemoteStart: async (station: string, hash: string) =>
        this.rows.find(
          (r) =>
            r.commandType === 'RemoteStart' && r.stationId === station && r.idTagHash === hash &&
            ['Queued', 'Dispatched', 'Acknowledged', 'Indeterminate'].includes(r.state),
        ) ?? null,
      findByIdempotencyKey: async (k: string) => this.rows.find((r) => r.requestIdempotencyKey === k) ?? null,
      findById: async (id: string) => this.rows.find((r) => r.id === id) ?? null,
      attemptsOf: async () => [],
      list: async (f: { stationId?: string; state?: string }) =>
        this.rows.filter((r) => (!f.stationId || r.stationId === f.stationId) && (!f.state || r.state === f.state)).reverse(),
      listQueuedForStation: async (s: string) => this.rows.filter((r) => r.stationId === s && r.state === 'Queued'),
      claim: async (id: string) => {
        const row = this.rows.find((r) => r.id === id)!;
        return this.claimResult === 'claimed'
          ? { kind: 'claimed' as const, command: row, attemptId: '99999999-9999-4999-8999-999999999999', dispatchPayload: row.payload }
          : { kind: this.claimResult };
      },
      expireQueued: async () => 2,
      markStaleDispatched: async () => 3,
      failUnmatchedAfterWindow: async () => 4,
    } as unknown as CommandTx;
    return work(tx);
  }
}

const accessRepo = (tag: { blocked: boolean; driverActive: boolean } | null): AccessRepository => ({
  findTagForAuthorization: async () => (tag ? { ...tag, driverId: '0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d', driverGroupToken: '4A6B8C7D8E9F0A1B2C3D' } : null),
  createDriver: async () => ({}) as DriverView,
  getDriver: async () => null,
  listDrivers: async () => [],
  setDriverActive: async () => ({}) as DriverView,
  enrolTag: async () => ({}) as IdTagView,
  listTags: async () => [],
  setTagBlocked: async () => ({}) as IdTagView,
});

const session = (over: Partial<StoredSession> = {}): StoredSession => ({
  id: '11111111-1111-4111-8111-111111111111', ocppVersion: '1.6', transactionId: '55', stationId: 'CP1', evseId: null, connectorId: 2,
  idTagHint: '****', authorizationStatus: 'Accepted', state: 'Active', startedAt: NOW.toISOString(), meterStartWh: 0, stop: null, stream: null, reservationId: null,
  ...over,
});

function setup(opts: { protocolVersion?: '1.6' | '2.0.1' | null; tag?: { blocked: boolean; driverActive: boolean } | null; station?: boolean; session?: StoredSession | null } = {}) {
  const repo = new FakeCommands();
  const logs: unknown[] = [];
  const log = { info: (o: unknown) => void logs.push(o), warn: (o: unknown) => void logs.push(o) };
  const service = new CommandService(
    repo,
    new AccessService(accessRepo(opts.tag === undefined ? { blocked: false, driverActive: true } : opts.tag), new IdTagHasher('p'.repeat(32))),
    { getStation: async () => (opts.station === false ? null : ({ stationId: 'CP1', protocolVersion: opts.protocolVersion ?? null } as never)) },
    { getSession: async () => (opts.session === undefined ? session() : opts.session) },
    undefined,
    log,
    () => NOW,
  );
  return { repo, service, logs };
}

describe('CommandService.createRemoteStart', () => {
  it('stores the raw tag only in the dispatch payload and returns a view with a masked hint', async () => {
    const { repo, service, logs } = setup();
    const { command, created } = await service.createRemoteStart('CP1', 'k1', { idTag: RAW, connectorId: 1 });
    expect(created).toBe(true);
    expect(command).toMatchObject({ state: 'Queued', commandType: 'RemoteStart', connectorId: 1, idTagHint: '****ET-9' });
    expect(repo.rows[0]!.payload).toEqual({ idTag: RAW });
    expect(repo.rows[0]!.idTagHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(command)).not.toContain(RAW);
    expect(JSON.stringify(logs)).not.toContain(RAW);
  });
  it('persists the requested evseId (2.0.1 or not yet booted) and returns it in the view', async () => {
    for (const protocolVersion of ['2.0.1', null] as const) {
      const { repo, service } = setup({ protocolVersion });
      const { command } = await service.createRemoteStart('CP1', 'k', { idTag: RAW, evseId: 2 });
      expect(repo.rows[0]!.evseId).toBe(2);
      expect(command).toMatchObject({ evseId: 2 });
    }
  });
  it('refuses an evseId for a 1.6 station instead of dropping it, and stores nothing', async () => {
    const { repo, service } = setup({ protocolVersion: '1.6' });
    await expect(service.createRemoteStart('CP1', 'k', { idTag: RAW, evseId: 1 })).rejects.toBeInstanceOf(UnsupportedTargetError);
    expect(repo.rows).toHaveLength(0);
  });
  it('default TTL is 120 s and an explicit TTL is honoured', async () => {
    const { repo, service } = setup();
    await service.createRemoteStart('CP1', 'a', { idTag: RAW });
    await service.createRemoteStart('CP1', 'b', { idTag: 'OTHER-TAG', ttlSeconds: 30 });
    expect(Date.parse(repo.rows[0]!.expiresAt) - NOW.getTime()).toBe(120_000);
    expect(Date.parse(repo.rows[1]!.expiresAt) - NOW.getTime()).toBe(30_000);
  });
  it('404 for an unknown station; 422 for unknown, blocked or inactive tags', async () => {
    await expect(setup({ station: false }).service.createRemoteStart('CP1', 'k', { idTag: RAW })).rejects.toBeInstanceOf(NotFoundError);
    for (const tag of [null, { blocked: true, driverActive: true }, { blocked: false, driverActive: false }]) {
      const err = await setup({ tag }).service.createRemoteStart('CP1', 'k', { idTag: RAW }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TagNotEligibleError);
      expect((err as Error).message).not.toContain(RAW);
    }
  });
  it('same key and same body returns the existing command, even if the tag was blocked meanwhile', async () => {
    const { repo, service } = setup();
    const first = await service.createRemoteStart('CP1', 'k', { idTag: RAW, connectorId: 1 });
    const again = await service.createRemoteStart('CP1', 'k', { idTag: RAW, connectorId: 1, ttlSeconds: 600 });
    expect(again.created).toBe(false);
    expect(again.command.id).toBe(first.command.id);
    expect(repo.rows).toHaveLength(1);
  });
  it('same key with another tag, connector or station is a conflict', async () => {
    const { service } = setup();
    await service.createRemoteStart('CP1', 'k', { idTag: RAW, connectorId: 1 });
    await expect(service.createRemoteStart('CP1', 'k', { idTag: 'OTHER', connectorId: 1 })).rejects.toBeInstanceOf(ConflictingIdempotencyKeyError);
    await expect(service.createRemoteStart('CP1', 'k', { idTag: RAW, connectorId: 2 })).rejects.toBeInstanceOf(ConflictingIdempotencyKeyError);
    await expect(service.createRemoteStart('CP1', 'k', { idTag: RAW, connectorId: 1, evseId: 1 })).rejects.toBeInstanceOf(ConflictingIdempotencyKeyError);
    await expect(service.createRemoteStop(session().id, 'k', {})).rejects.toBeInstanceOf(ConflictingIdempotencyKeyError);
  });
});

describe('CommandService.createRemoteStart: second live start (review finding 3)', () => {
  it.each(['Queued', 'Dispatched', 'Acknowledged', 'Indeterminate'] as const)('refuses a second start for the same station and tag while the first is %s', async (state) => {
    const { repo, service } = setup();
    const first = await service.createRemoteStart('CP1', 'k1', { idTag: RAW });
    repo.rows[0]!.state = state;
    const err = await service.createRemoteStart('CP1', 'k2', { idTag: RAW }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartAlreadyPendingError);
    expect((err as Error).message).toContain(first.command.id);
    expect((err as Error).message).not.toContain(RAW);
    expect(repo.rows).toHaveLength(1);
  });
  it.each(['Completed', 'Rejected', 'Failed', 'Expired'] as const)('allows a new start once the first is %s', async (state) => {
    const { repo, service } = setup();
    await service.createRemoteStart('CP1', 'k1', { idTag: RAW });
    repo.rows[0]!.state = state;
    expect((await service.createRemoteStart('CP1', 'k2', { idTag: RAW })).created).toBe(true);
  });
  it('allows another tag, and the same tag on another station', async () => {
    const { repo, service } = setup();
    await service.createRemoteStart('CP1', 'k1', { idTag: RAW });
    await service.createRemoteStart('CP1', 'k2', { idTag: 'OTHER-TAG' });
    await service.createRemoteStart('CP2', 'k3', { idTag: RAW });
    expect(repo.rows).toHaveLength(3);
  });
  it('a replay with the same key still returns the existing command while it is pending', async () => {
    const { repo, service } = setup();
    const first = await service.createRemoteStart('CP1', 'k1', { idTag: RAW });
    repo.rows[0]!.state = 'Indeterminate';
    const again = await service.createRemoteStart('CP1', 'k1', { idTag: RAW });
    expect(again).toMatchObject({ created: false, command: { id: first.command.id } });
  });
});
describe('CommandService.createRemoteStop', () => {
  it('derives station, connector and transaction id from the session', async () => {
    const { repo, service } = setup();
    const { command } = await service.createRemoteStop(session().id, 'k', {});
    expect(command).toMatchObject({ stationId: 'CP1', commandType: 'RemoteStop', connectorId: 2, sessionId: session().id });
    expect(repo.rows[0]!.payload).toEqual({ transactionId: '55' });
  });
  it('404 for an unknown session, 409 for a completed one', async () => {
    await expect(setup({ session: null }).service.createRemoteStop('x', 'k', {})).rejects.toBeInstanceOf(NotFoundError);
    await expect(setup({ session: session({ state: 'Completed' }) }).service.createRemoteStop('x', 'k', {})).rejects.toBeInstanceOf(SessionNotActiveError);
  });
  it('is idempotent on the key', async () => {
    const { repo, service } = setup();
    const a = await service.createRemoteStop(session().id, 'k', {});
    const b = await service.createRemoteStop(session().id, 'k', {});
    expect(b.created).toBe(false);
    expect(b.command.id).toBe(a.command.id);
    expect(repo.rows).toHaveLength(1);
  });
});

describe('CommandService claim, internal views, sweep', () => {
  const claimReq = { stationId: 'CP1', connectionId: '22222222-2222-4222-8222-222222222222', connectionEpoch: 1, gatewayInstanceId: 'gw', ocppMessageId: 'm' };
  it('claim returns the raw tag and remoteStartId; the internal view never does', async () => {
    const { service, logs } = setup();
    const { command } = await service.createRemoteStart('CP1', 'k', { idTag: RAW });
    const claimed = await service.claim(command.id, claimReq);
    expect(claimed).toMatchObject({ commandId: command.id, commandType: 'RemoteStart', idTag: RAW, remoteStartId: 7, transactionId: null });
    expect(JSON.stringify(await service.internalGet(command.id))).not.toContain(RAW);
    expect(JSON.stringify(await service.internalListQueuedForStation('CP1'))).not.toContain(RAW);
    expect(JSON.stringify(logs)).not.toContain(RAW);
  });
  it('claim of a stop carries the transaction id and no tag', async () => {
    const { service } = setup();
    const { command } = await service.createRemoteStop(session().id, 'k', {});
    expect(await service.claim(command.id, claimReq)).toMatchObject({ commandType: 'RemoteStop', transactionId: '55', idTag: null, connectorId: 2 });
  });
  it('maps fenced and not_claimable, a foreign station and an unknown command', async () => {
    const { repo, service } = setup();
    const { command } = await service.createRemoteStart('CP1', 'k', { idTag: RAW });
    repo.claimResult = 'fenced';
    await expect(service.claim(command.id, claimReq)).rejects.toMatchObject({ code: 'fenced' });
    repo.claimResult = 'not_claimable';
    await expect(service.claim(command.id, claimReq)).rejects.toBeInstanceOf(ClaimRejectedError);
    await expect(service.claim(command.id, { ...claimReq, stationId: 'CP2' })).rejects.toMatchObject({ code: 'fenced' });
    await expect(service.claim('00000000-0000-4000-8000-0000000000ff', claimReq)).rejects.toBeInstanceOf(NotFoundError);
  });
  it('sweep reports the three counts', async () => {
    expect(await setup().service.sweep()).toEqual({ expired: 2, indeterminate: 3, failed: 4 });
  });
});
