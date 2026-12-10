import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { AccessService, CommandService } from '@csms/charging-control';
import type { ClaimedCommand, CommandOutcomeKind, CommandState, InboundEventEnvelope } from '@csms/contracts';
import { IdTagHasher } from '@csms/domain-access';
import { createLogger } from '@csms/observability';
import { insertStation, PgAccessRepository, PgCommandRepository, PgSessionReadRepository, PgStationRepository } from '@csms/persistence';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { INTERNAL_TOKEN, OPERATOR_TOKEN, TEST_PEPPER, operator, startControl } from '../support/stack.js';

// ADR 0008: remote start/stop commands against Control only (the gateway is simulated through the internal API).
const RAW_TAG = 'RMTSECRET01';
const OTHER_TAG = 'RMTOTHER002';

describe('Remote commands in Control (ADR 0008)', () => {
  let db: TestDatabase;
  let control: Awaited<ReturnType<typeof startControl>>;
  let commands: CommandService;
  let op: ReturnType<typeof operator>;
  const logs: string[] = [];
  let n = 0;
  let ts = 0;

  beforeAll(async () => {
    db = await createTestDatabase();
    const sink = new Writable({ write: (c: Buffer, _e, cb) => void (logs.push(c.toString()), cb()) });
    const logger = createLogger('test', 'trace', sink);
    control = await startControl(db.pool, { logger });
    op = operator(control.url);
    const access = new AccessService(new PgAccessRepository(db.pool), new IdTagHasher(TEST_PEPPER));
    commands = new CommandService(new PgCommandRepository(db.pool), access, new PgStationRepository(db.pool), new PgSessionReadRepository(db.pool), undefined, logger);
    const d = (await (await op.call('POST', '/api/v1/drivers', { displayName: 'Remote' })).json()) as { id: string };
    for (const t of [RAW_TAG, OTHER_TAG]) expect((await op.call('POST', `/api/v1/drivers/${d.id}/tags`, { idTag: t })).status).toBe(201);
  });
  afterAll(async () => {
    await control.app.close();
    await db.drop();
  });

  const internal = (method: string, path: string, body?: unknown) =>
    fetch(control.url + path, {
      method,
      headers: { authorization: `Bearer ${INTERNAL_TOKEN}`, ...(body !== undefined && { 'content-type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });

  interface St { stationId: string; connectionId: string; epoch: number }
  async function station(): Promise<St> {
    const stationId = `RC-${++n}`;
    await insertStation(db.pool, stationId, 'Accepted', 'hash');
    const connectionId = randomUUID();
    const res = await internal('POST', `/internal/stations/${stationId}/connectivity`, { event: 'connected', connectionId, at: new Date().toISOString() });
    return { stationId, connectionId, epoch: ((await res.json()) as { connectionEpoch: number }).connectionEpoch };
  }
  const claimReq = (s: St) => ({ stationId: s.stationId, connectionId: s.connectionId, connectionEpoch: s.epoch, gatewayInstanceId: 'gw-1', ocppMessageId: randomUUID() });
  async function claim(id: string, s: St): Promise<ClaimedCommand> {
    const res = await internal('POST', `/internal/commands/${id}/claim`, claimReq(s));
    expect(res.status).toBe(200);
    return (await res.json()) as ClaimedCommand;
  }
  const row = async (id: string) =>
    (await db.pool.query('SELECT state, matched_session_id, dispatch_payload FROM operation.remote_command WHERE id = $1', [id])).rows[0] as {
      state: CommandState; matched_session_id: string | null; dispatch_payload: unknown;
    };
  const attempt = async (id: string) =>
    (await db.pool.query('SELECT outcome FROM operation.command_attempt WHERE command_id = $1', [id])).rows[0] as { outcome: string | null };

  async function outcome(c: ClaimedCommand, kind: CommandOutcomeKind, s: St, key = `${c.commandId}:${c.attemptId}`, observedAt = '2030-01-01T00:00:00.000Z') {
    const env: InboundEventEnvelope = {
      schemaVersion: 1, idempotencyKey: key, stationId: s.stationId, ocppVersion: '1.6', connectionId: s.connectionId,
      ocppMessageId: randomUUID().slice(0, 36), receivedAt: new Date().toISOString(), eventType: 'CommandOutcome',
      payload: { commandId: c.commandId, attemptId: c.attemptId, outcome: kind, observedAt },
    };
    const res = await internal('POST', '/internal/ocpp/events', env);
    expect(res.status).toBe(200);
    return ((await res.json()) as { outcome: string }).outcome;
  }
  async function startTx16(s: St, idTag = RAW_TAG, connectorId = 1) {
    const res = await internal('POST', '/internal/ocpp/start-transaction', {
      stationId: s.stationId, ocppVersion: '1.6', connectionId: s.connectionId, ocppMessageId: randomUUID().slice(0, 36),
      receivedAt: new Date().toISOString(), connectorId, idTag, meterStartWh: 100, timestamp: new Date(Date.UTC(2030, 0, 1, 0, 0, ++ts)).toISOString(),
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { transactionId: number }).transactionId;
  }
  async function sessionId(stationId: string): Promise<string> {
    return (await db.pool.query('SELECT id FROM session.charging_session WHERE station_id = $1 ORDER BY received_at DESC LIMIT 1', [stationId])).rows[0].id as string;
  }
  async function stopTx16(s: St, transactionId: number) {
    const env: InboundEventEnvelope = {
      schemaVersion: 1, idempotencyKey: `1.6:${s.stationId}:${s.connectionId}:${randomUUID().slice(0, 8)}:StopTransaction`, stationId: s.stationId,
      ocppVersion: '1.6', connectionId: s.connectionId, ocppMessageId: randomUUID().slice(0, 36), receivedAt: new Date().toISOString(), eventType: 'StopTransaction',
      payload: { transactionId, meterStopWh: 500, timestamp: new Date().toISOString(), reason: 'Remote' },
    };
    expect(((await (await internal('POST', '/internal/ocpp/events', env)).json()) as { outcome: string }).outcome).toBe('applied');
  }
  const started201 = (s: St, transactionId: string, extra: Record<string, unknown> = {}) => ({
    stationId: s.stationId, ocppVersion: '2.0.1', connectionId: s.connectionId, ocppMessageId: randomUUID().slice(0, 36), receivedAt: new Date().toISOString(),
    eventType: 'Started', transactionId, seqNo: 0, timestamp: new Date(Date.UTC(2030, 0, 2, 0, 0, ++ts)).toISOString(), triggerReason: 'RemoteStart',
    evseId: 1, connectorId: 1, idToken: { idToken: RAW_TAG, type: 'ISO14443' }, ...extra,
  });
  async function ended201(s: St, transactionId: string) {
    const env: InboundEventEnvelope = {
      schemaVersion: 1, idempotencyKey: `2.0.1:${s.stationId}:${s.connectionId}:${randomUUID().slice(0, 8)}:TransactionEvent`, stationId: s.stationId,
      ocppVersion: '2.0.1', connectionId: s.connectionId, ocppMessageId: randomUUID().slice(0, 36), receivedAt: new Date().toISOString(), eventType: 'TransactionEvent',
      payload: { eventType: 'Ended', transactionId, seqNo: 1, timestamp: new Date(Date.UTC(2030, 0, 2, 1, 0, 0)).toISOString(), triggerReason: 'RemoteStop', stoppedReason: 'Remote' },
    };
    expect(((await (await internal('POST', '/internal/ocpp/events', env)).json()) as { outcome: string }).outcome).toBe('applied');
  }

  it('1.6 remote start: create, claim, StartTransaction by the same tag completes the command and scrubs the tag', async () => {
    const s = await station();
    const { command, created } = await commands.createRemoteStart(s.stationId, `k-${randomUUID()}`, { idTag: RAW_TAG, connectorId: 1 });
    expect(created).toBe(true);
    expect(await row(command.id)).toMatchObject({ state: 'Queued', dispatch_payload: { idTag: RAW_TAG } });
    const claimed = await claim(command.id, s);
    expect(claimed).toMatchObject({ commandType: 'RemoteStart', idTag: RAW_TAG, connectorId: 1 });
    expect((await row(command.id)).state).toBe('Dispatched');
    await startTx16(s);
    const done = await row(command.id);
    expect(done).toMatchObject({ state: 'Completed', matched_session_id: await sessionId(s.stationId), dispatch_payload: {} });
    // The late Accepted outcome only records evidence.
    expect(await outcome(claimed, 'Accepted', s)).toBe('applied');
    expect((await row(command.id)).state).toBe('Completed');
    expect((await attempt(command.id)).outcome).toBe('Accepted');
  });

  it('REORDER: an observation before the outcome keeps Completed; a redelivered outcome is a duplicate', async () => {
    const s = await station();
    const { command } = await commands.createRemoteStart(s.stationId, `k-${randomUUID()}`, { idTag: RAW_TAG, connectorId: 1 });
    const claimed = await claim(command.id, s);
    await startTx16(s);
    expect((await row(command.id)).state).toBe('Completed');
    expect(await outcome(claimed, 'Accepted', s)).toBe('applied');
    expect(await outcome(claimed, 'Accepted', s)).toBe('duplicate'); // same inbox key
    expect(await outcome(claimed, 'Accepted', s, `other-${randomUUID()}`)).toBe('duplicate'); // new key, attempt already has an outcome
    expect((await row(command.id)).state).toBe('Completed');
  });

  it('outcomes move the command: Accepted -> Acknowledged, Rejected, CallError -> Failed; terminal payloads are scrubbed', async () => {
    const mk = async () => {
      const s = await station(); // one live start per station and tag (review finding 3)
      const { command } = await commands.createRemoteStart(s.stationId, `k-${randomUUID()}`, { idTag: RAW_TAG });
      return { s, claimed: await claim(command.id, s) };
    };
    const { s: sa, claimed: a } = await mk();
    await outcome(a, 'Accepted', sa);
    expect(await row(a.commandId)).toMatchObject({ state: 'Acknowledged', dispatch_payload: {} }); // scrubbed by the claim
    const { s: sr, claimed: r } = await mk();
    await outcome(r, 'Rejected', sr);
    expect(await row(r.commandId)).toMatchObject({ state: 'Rejected', dispatch_payload: {} });
    const { s: sf, claimed: f } = await mk();
    await outcome(f, 'CallError', sf);
    expect(await row(f.commandId)).toMatchObject({ state: 'Failed', dispatch_payload: {} });
  });

  it('an outcome for an unknown command or attempt is no_transaction', async () => {
    const s = await station();
    const ghost: ClaimedCommand = { commandId: randomUUID(), attemptId: randomUUID(), stationId: s.stationId, commandType: 'RemoteStart', connectorId: null, evseId: null, transactionId: null, idTag: null, remoteStartId: null, reservation: null };
    expect(await outcome(ghost, 'Accepted', s)).toBe('no_transaction');
    const { command } = await commands.createRemoteStart(s.stationId, `k-${randomUUID()}`, { idTag: RAW_TAG });
    expect(await outcome({ ...ghost, commandId: command.id }, 'Accepted', s)).toBe('no_transaction');
    expect((await row(command.id)).state).toBe('Queued');
  });

  it('Timeout makes the command Indeterminate; a matching observation then completes it', async () => {
    const s = await station();
    const { command } = await commands.createRemoteStart(s.stationId, `k-${randomUUID()}`, { idTag: RAW_TAG, connectorId: 1 });
    const claimed = await claim(command.id, s);
    expect(await outcome(claimed, 'Timeout', s)).toBe('applied');
    expect((await row(command.id)).state).toBe('Indeterminate');
    await startTx16(s);
    expect(await row(command.id)).toMatchObject({ state: 'Completed', dispatch_payload: {} });
  });

  it('a start by another tag or on another connector does not complete the command', async () => {
    const s = await station();
    const { command } = await commands.createRemoteStart(s.stationId, `k-${randomUUID()}`, { idTag: RAW_TAG, connectorId: 1 });
    await claim(command.id, s);
    await startTx16(s, OTHER_TAG, 1);
    await startTx16(s, RAW_TAG, 2);
    expect((await row(command.id)).state).toBe('Dispatched');
  });

  it('2.0.1 remote start is matched by remoteStartId, even when the tag differs', async () => {
    const s = await station();
    const { command } = await commands.createRemoteStart(s.stationId, `k-${randomUUID()}`, { idTag: RAW_TAG });
    const claimed = await claim(command.id, s);
    expect(claimed.remoteStartId).toEqual(expect.any(Number));
    // Another start without the id and with another tag: no match.
    const wrong = await internal('POST', '/internal/ocpp/transaction-event', started201(s, 'tx-other', { idToken: { idToken: OTHER_TAG, type: 'ISO14443' } }));
    expect(wrong.status).toBe(200);
    expect((await row(command.id)).state).toBe('Dispatched');
    const ok = await internal('POST', '/internal/ocpp/transaction-event', started201(s, 'tx-remote', { idToken: { idToken: OTHER_TAG, type: 'ISO14443' }, remoteStartId: claimed.remoteStartId }));
    expect(ok.status).toBe(200);
    const sid = (await db.pool.query('SELECT id FROM session.charging_session WHERE station_id = $1 AND external_transaction_id = $2', [s.stationId, 'tx-remote'])).rows[0].id;
    expect(await row(command.id)).toMatchObject({ state: 'Completed', matched_session_id: sid, dispatch_payload: {} });
  });

  it('2.0.1 remote start falls back to tag hash plus EVSE without remoteStartId', async () => {
    const s = await station();
    const { command } = await commands.createRemoteStart(s.stationId, `k-${randomUUID()}`, { idTag: RAW_TAG });
    await claim(command.id, s);
    expect((await internal('POST', '/internal/ocpp/transaction-event', started201(s, 'tx-fallback'))).status).toBe(200);
    expect((await row(command.id)).state).toBe('Completed');
  });

  it('1.6 remote stop completes on StopTransaction of the target session only', async () => {
    const s = await station();
    const target = await startTx16(s, OTHER_TAG, 1);
    const targetId = await sessionId(s.stationId);
    const bystander = await startTx16(s, OTHER_TAG, 2);
    const { command } = await commands.createRemoteStop(targetId, `k-${randomUUID()}`, {});
    const claimed = await claim(command.id, s);
    expect(claimed).toMatchObject({ commandType: 'RemoteStop', transactionId: String(target), idTag: null, connectorId: 1 });
    await outcome(claimed, 'Accepted', s);
    expect((await row(command.id)).state).toBe('Acknowledged');
    await stopTx16(s, bystander);
    expect((await row(command.id)).state).toBe('Acknowledged');
    await stopTx16(s, target);
    expect((await row(command.id)).state).toBe('Completed');
  });

  it('2.0.1 remote stop completes when the projection applies Ended', async () => {
    const s = await station();
    expect((await internal('POST', '/internal/ocpp/transaction-event', started201(s, 'tx-stop'))).status).toBe(200);
    const sid = await sessionId(s.stationId);
    const { command } = await commands.createRemoteStop(sid, `k-${randomUUID()}`, {});
    const claimed = await claim(command.id, s);
    expect(claimed).toMatchObject({ transactionId: 'tx-stop', evseId: 1 });
    await ended201(s, 'tx-stop');
    expect((await row(command.id)).state).toBe('Completed');
    // The session is complete now: a second remote stop is refused.
    await expect(commands.createRemoteStop(sid, `k-${randomUUID()}`, {})).rejects.toMatchObject({ name: 'SessionNotActiveError' });
  });

  it('claim is fenced for a stale epoch or connection and refuses a second claim', async () => {
    const s = await station();
    const { command } = await commands.createRemoteStart(s.stationId, `k-${randomUUID()}`, { idTag: RAW_TAG });
    const stale = await internal('POST', `/internal/commands/${command.id}/claim`, { ...claimReq(s), connectionEpoch: s.epoch + 1 });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: 'fenced' } });
    expect((await row(command.id)).state).toBe('Queued');
    await claim(command.id, s);
    const again = await internal('POST', `/internal/commands/${command.id}/claim`, claimReq(s));
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: { code: 'not_claimable' } });
    expect((await internal('POST', `/internal/commands/${randomUUID()}/claim`, claimReq(s))).status).toBe(404);
  });

  it('internal views: queued list in creation order, no raw tag', async () => {
    const s = await station();
    const a = await commands.createRemoteStart(s.stationId, `k-${randomUUID()}`, { idTag: RAW_TAG });
    const b = await commands.createRemoteStart(s.stationId, `k-${randomUUID()}`, { idTag: OTHER_TAG });
    await claim(b.command.id, s);
    const list = await internal('GET', `/internal/stations/${s.stationId}/commands?state=Queued`);
    expect(list.status).toBe(200);
    const body = await list.json();
    expect(body).toEqual({ items: [expect.objectContaining({ id: a.command.id, state: 'Queued', commandType: 'RemoteStart', stationId: s.stationId })] });
    const one = await internal('GET', `/internal/commands/${a.command.id}`);
    expect(one.status).toBe(200);
    const text = JSON.stringify(body) + (await one.text());
    expect(text).not.toContain(RAW_TAG);
    expect((await internal('GET', `/internal/commands/${randomUUID()}`)).status).toBe(404);
    expect((await internal('GET', `/internal/stations/${s.stationId}/commands?state=Completed`)).status).toBe(400);
    expect((await fetch(`${control.url}/internal/commands/${a.command.id}`)).status).toBe(401);
  });

  it('idempotency: same key and body returns the command; another body is rejected', async () => {
    const s = await station();
    const key = `k-${randomUUID()}`;
    const first = await commands.createRemoteStart(s.stationId, key, { idTag: RAW_TAG, connectorId: 1 });
    const again = await commands.createRemoteStart(s.stationId, key, { idTag: RAW_TAG, connectorId: 1 });
    expect(again).toMatchObject({ created: false, command: { id: first.command.id } });
    await expect(commands.createRemoteStart(s.stationId, key, { idTag: OTHER_TAG, connectorId: 1 })).rejects.toMatchObject({ name: 'ConflictingIdempotencyKeyError' });
    expect((await db.pool.query('SELECT count(*)::int AS n FROM operation.remote_command WHERE request_idempotency_key = $1', [key])).rows[0].n).toBe(1);
  });

  it('sweep: expires Queued past the TTL and turns a stale Dispatched into Indeterminate, idempotently', async () => {
    const s = await station();
    const expiring = (await commands.createRemoteStart(s.stationId, `k-${randomUUID()}`, { idTag: RAW_TAG })).command;
    // One live start per station and tag (review finding 3), so each command uses its own station.
    const s2 = await station();
    const s3 = await station();
    const stale = (await commands.createRemoteStart(s2.stationId, `k-${randomUUID()}`, { idTag: RAW_TAG })).command;
    const fresh = (await commands.createRemoteStart(s3.stationId, `k-${randomUUID()}`, { idTag: RAW_TAG })).command;
    await claim(stale.id, s2);
    await claim(fresh.id, s3);
    await db.pool.query("UPDATE operation.remote_command SET expires_at = now() - interval '1 minute' WHERE id = $1", [expiring.id]);
    await db.pool.query("UPDATE operation.remote_command SET dispatched_at = now() - interval '90 seconds' WHERE id = $1", [stale.id]);
    const res = await internal('POST', '/internal/commands/sweep');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ expired: 1, indeterminate: 1, failed: 0, reservationsExpired: 0 });
    expect(await row(expiring.id)).toMatchObject({ state: 'Expired', dispatch_payload: {} });
    expect(await row(stale.id)).toMatchObject({ state: 'Indeterminate', dispatch_payload: {} });
    expect((await row(fresh.id)).state).toBe('Dispatched');
    expect(await (await internal('POST', '/internal/commands/sweep')).json()).toEqual({ expired: 0, indeterminate: 0, failed: 0, reservationsExpired: 0 });
  });

  it('claim returns the raw tag once and leaves dispatch_payload empty (review finding 1)', async () => {
    const s = await station();
    const { command } = await commands.createRemoteStart(s.stationId, `k-${randomUUID()}`, { idTag: RAW_TAG, connectorId: 1 });
    const claimed = await claim(command.id, s);
    expect(claimed.idTag).toBe(RAW_TAG);
    expect((await row(command.id)).dispatch_payload).toEqual({});
  });
  it('sweep: Indeterminate past the match window becomes Failed, before it stays Indeterminate, idempotently', async () => {
    const s1 = await station();
    const s2 = await station();
    const late = (await commands.createRemoteStart(s1.stationId, `k-${randomUUID()}`, { idTag: RAW_TAG })).command;
    const early = (await commands.createRemoteStart(s2.stationId, `k-${randomUUID()}`, { idTag: RAW_TAG })).command;
    const a = await claim(late.id, s1);
    const b = await claim(early.id, s2);
    await outcome(a, 'Timeout', s1);
    await outcome(b, 'Timeout', s2);
    expect((await row(late.id)).state).toBe('Indeterminate');
    await db.pool.query("UPDATE operation.remote_command SET dispatched_at = now() - interval '10 minutes' WHERE id = $1", [late.id]);
    await db.pool.query("UPDATE operation.remote_command SET dispatched_at = now() - interval '10 seconds' WHERE id = $1", [early.id]);
    const first = (await (await internal('POST', '/internal/commands/sweep')).json()) as { failed: number };
    expect(first.failed).toBeGreaterThanOrEqual(1);
    expect(await row(late.id)).toMatchObject({ state: 'Failed', dispatch_payload: {} });
    expect((await row(early.id)).state).toBe('Indeterminate');
    // Late Accepted evidence on a Failed command only records on the attempt; a later match does not complete it.
    await outcome(a, 'Accepted', s1, `${a.commandId}:${a.attemptId}:late`);
    expect((await row(late.id)).state).toBe('Failed');
    expect(((await (await internal('POST', '/internal/commands/sweep')).json()) as { failed: number }).failed).toBe(0);
  });
  describe('second live RemoteStart (review finding 3)', () => {
    const create = (s: St, key: string, tag = RAW_TAG) => startReq(s.stationId, key, { idTag: tag, connectorId: 1 });
    it('409 start_already_pending names the blocking command; no raw tag in the message', async () => {
      const s = await station();
      const first = (await (await create(s, `op-${randomUUID()}`)).json()) as View;
      const second = await create(s, `op-${randomUUID()}`);
      expect(second.status).toBe(409);
      const body = (await second.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe('start_already_pending');
      expect(body.error.message).toContain(first.id);
      expect(body.error.message).not.toContain(RAW_TAG);
    });
    it.each(['Dispatched', 'Acknowledged', 'Indeterminate'] as const)('still blocked while the first is %s', async (state) => {
      const s = await station();
      const first = (await (await create(s, `op-${randomUUID()}`)).json()) as View;
      await db.pool.query('UPDATE operation.remote_command SET state = $2, dispatched_at = now() WHERE id = $1', [first.id, state]);
      expect((await create(s, `op-${randomUUID()}`)).status).toBe(409);
    });
    it('different tag or different station is allowed', async () => {
      const s = await station();
      const other = await station();
      expect((await create(s, `op-${randomUUID()}`)).status).toBe(201);
      expect((await create(s, `op-${randomUUID()}`, OTHER_TAG)).status).toBe(201);
      expect((await create(other, `op-${randomUUID()}`)).status).toBe(201);
    });
    it.each(['Completed', 'Rejected', 'Failed', 'Expired'] as const)('allowed again once the first is %s', async (state) => {
      const s = await station();
      const first = (await (await create(s, `op-${randomUUID()}`)).json()) as View;
      await db.pool.query('UPDATE operation.remote_command SET state = $2 WHERE id = $1', [first.id, state]);
      expect((await create(s, `op-${randomUUID()}`)).status).toBe(201);
    });
    it('a Queued command past its TTL that is not yet swept does not block', async () => {
      const s = await station();
      const first = (await (await create(s, `op-${randomUUID()}`)).json()) as View;
      await db.pool.query("UPDATE operation.remote_command SET expires_at = now() - interval '1 minute' WHERE id = $1", [first.id]);
      expect((await create(s, `op-${randomUUID()}`)).status).toBe(201);
    });
    it('the same Idempotency-Key still returns the existing command (200) while it is pending', async () => {
      const s = await station();
      const key = `op-${randomUUID()}`;
      const first = (await (await create(s, key)).json()) as View;
      await db.pool.query("UPDATE operation.remote_command SET state = 'Indeterminate', dispatched_at = now() WHERE id = $1", [first.id]);
      const replay = await create(s, key);
      expect(replay.status).toBe(200);
      expect(((await replay.json()) as View).id).toBe(first.id);
    });
    it('two concurrent creates with different keys give one 201 and one 409', async () => {
      for (let i = 0; i < 5; i++) {
        const s = await station();
        const results = await Promise.all([create(s, `op-${randomUUID()}`), create(s, `op-${randomUUID()}`)]);
        expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
        expect(
          (await db.pool.query("SELECT count(*)::int AS n FROM operation.remote_command WHERE station_id = $1 AND command_type = 'RemoteStart'", [s.stationId])).rows[0].n,
        ).toBe(1);
      }
    });
  });
  it('the raw idTag never appears in outbox rows, logs, or internal and command views', async () => {
    const s = await station();
    const { command } = await commands.createRemoteStart(s.stationId, `k-${randomUUID()}`, { idTag: RAW_TAG, connectorId: 1 });
    const claimed = await claim(command.id, s);
    await outcome(claimed, 'Accepted', s);
    await startTx16(s);
    const outbox = JSON.stringify((await db.pool.query('SELECT payload FROM messaging.outbox_event')).rows);
    expect(outbox).toContain(command.id);
    expect(outbox).not.toContain(RAW_TAG);
    expect(outbox.toLowerCase()).not.toContain(RAW_TAG.toLowerCase());
    expect(logs.join('')).not.toContain(RAW_TAG);
    expect(JSON.stringify(await commands.getCommand(command.id))).not.toContain(RAW_TAG);
    expect(JSON.stringify(await commands.listCommands({ stationId: s.stationId }))).not.toContain(RAW_TAG);
    expect(JSON.stringify(await (await internal('GET', `/internal/commands/${command.id}`)).json())).not.toContain(RAW_TAG);
    expect(JSON.stringify((await db.pool.query('SELECT * FROM operation.remote_command WHERE id = $1', [command.id])).rows)).not.toContain(RAW_TAG);
    expect(JSON.stringify((await db.pool.query('SELECT * FROM operation.command_attempt WHERE command_id = $1', [command.id])).rows)).not.toContain(RAW_TAG);
  });
  // ----- Operator HTTP API -----
  const http = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(control.url + path, {
      method,
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json', ...headers },
      ...(body !== undefined && { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
  const startReq = (stationId: string, key: string | null, body: unknown) =>
    http('POST', `/api/v1/stations/${stationId}/commands/remote-start`, body, key === null ? {} : { 'idempotency-key': key });
  const stopReq = (sessionId: string, key: string | null, body?: unknown) =>
    http('POST', `/api/v1/sessions/${sessionId}/remote-stop`, body ?? '', key === null ? {} : { 'idempotency-key': key });
  interface View { id: string; state: string; idTagHint: string | null; attempts: unknown[]; commandType: string; stationId: string; sessionId: string | null }

  it('operator HTTP: remote start end to end, replay, hint after terminal, no raw tag in GET', async () => {
    const s = await station();
    const key = `op-${randomUUID()}`;
    const res = await startReq(s.stationId, key, { idTag: RAW_TAG, connectorId: 1 });
    expect(res.status).toBe(201);
    const created = (await res.json()) as View;
    expect(created).toMatchObject({ state: 'Queued', commandType: 'RemoteStart', stationId: s.stationId, idTagHint: '****ET01' });
    const replay = await startReq(s.stationId, key, { idTag: RAW_TAG, connectorId: 1 });
    expect(replay.status).toBe(200);
    expect(((await replay.json()) as View).id).toBe(created.id);
    const claimed = await claim(created.id, s);
    await outcome(claimed, 'Accepted', s);
    const mid = await http('GET', `/api/v1/commands/${created.id}`);
    expect(mid.status).toBe(200);
    const midBody = await mid.text();
    expect(midBody).not.toContain(RAW_TAG);
    expect(JSON.parse(midBody)).toMatchObject({ state: 'Acknowledged', idTagHint: '****ET01' });
    expect((JSON.parse(midBody) as View).attempts).toHaveLength(1);
    await startTx16(s);
    const doneText = await (await http('GET', `/api/v1/commands/${created.id}`)).text();
    expect(doneText).not.toContain(RAW_TAG);
    expect(JSON.parse(doneText)).toMatchObject({ state: 'Completed', idTagHint: '****ET01' });
    expect((JSON.parse(doneText) as View).sessionId).toBe(await sessionId(s.stationId));
    const listText = await (await http('GET', `/api/v1/commands?stationId=${s.stationId}`)).text();
    expect(listText).not.toContain(RAW_TAG);
    expect(JSON.stringify((await db.pool.query('SELECT id_tag_hint FROM operation.remote_command WHERE id = $1', [created.id])).rows)).toContain('****ET01');
  });

  it('operator HTTP: remote stop end to end with an empty JSON body, replay, and 409 when not active', async () => {
    const s = await station();
    const txId = await startTx16(s);
    const sid = await sessionId(s.stationId);
    const key = `op-${randomUUID()}`;
    const res = await stopReq(sid, key);
    expect(res.status).toBe(201);
    const created = (await res.json()) as View;
    expect(created).toMatchObject({ commandType: 'RemoteStop', state: 'Queued', sessionId: sid });
    const again = await stopReq(sid, key, {});
    expect(again.status).toBe(200);
    expect(((await again.json()) as View).id).toBe(created.id);
    const claimed = await claim(created.id, s);
    expect(claimed).toMatchObject({ commandType: 'RemoteStop', transactionId: String(txId) });
    await outcome(claimed, 'Accepted', s);
    await stopTx16(s, txId);
    expect(((await (await http('GET', `/api/v1/commands/${created.id}`)).json()) as View).state).toBe('Completed');
    expect((await stopReq(sid, `op-${randomUUID()}`)).status).toBe(409);
    expect((await stopReq(randomUUID(), `op-${randomUUID()}`)).status).toBe(404);
  });

  it('operator HTTP: idempotency conflicts, missing header, scoping per station, unknown targets', async () => {
    const s = await station();
    const s2 = await station();
    const key = `op-${randomUUID()}`;
    const first = (await (await startReq(s.stationId, key, { idTag: RAW_TAG, connectorId: 1 })).json()) as View;
    expect((await startReq(s.stationId, key, { idTag: RAW_TAG, connectorId: 2 })).status).toBe(422);
    const diffTag = await startReq(s.stationId, key, { idTag: OTHER_TAG, connectorId: 1 });
    expect(diffTag.status).toBe(422);
    expect(((await diffTag.json()) as { error: { code: string } }).error.code).toBe('idempotency_key_conflict');
    expect((await startReq(s.stationId, null, { idTag: RAW_TAG })).status).toBe(400);
    expect((await startReq(s.stationId, 'x'.repeat(201), { idTag: RAW_TAG })).status).toBe(400);
    expect((await stopReq(randomUUID(), null)).status).toBe(400);
    const other = await startReq(s2.stationId, key, { idTag: RAW_TAG, connectorId: 1 });
    expect(other.status).toBe(201);
    expect(((await other.json()) as View).id).not.toBe(first.id);
    expect((await startReq('NO-SUCH-STATION', key, { idTag: RAW_TAG })).status).toBe(404);
    const unknownTag = await startReq(s.stationId, `op-${randomUUID()}`, { idTag: 'NEVERENROLLED1' });
    expect(unknownTag.status).toBe(422);
    expect(((await unknownTag.json()) as { error: { code: string } }).error.code).toBe('tag_not_eligible');
    expect((await http('GET', `/api/v1/commands/${randomUUID()}`)).status).toBe(404);
    expect((await http('GET', '/api/v1/commands/not-a-uuid')).status).toBe(400);
  });

  it('operator HTTP: list filters by station and state, newest first, validates state', async () => {
    const s = await station();
    const a = (await (await startReq(s.stationId, `op-${randomUUID()}`, { idTag: RAW_TAG, connectorId: 1 })).json()) as View;
    const b = (await (await startReq(s.stationId, `op-${randomUUID()}`, { idTag: OTHER_TAG, connectorId: 2 })).json()) as View;
    await claim(b.id, s);
    const list = async (q: string) => ((await (await http('GET', `/api/v1/commands?${q}`)).json()) as { items: View[] }).items;
    expect((await list(`stationId=${s.stationId}`)).map((c) => c.id)).toEqual([b.id, a.id]);
    expect((await list(`stationId=${s.stationId}&state=Queued`)).map((c) => c.id)).toEqual([a.id]);
    expect((await list(`stationId=${s.stationId}&state=Dispatched`)).map((c) => c.id)).toEqual([b.id]);
    expect((await list(`state=Dispatched`)).map((c) => c.id)).toContain(b.id);
    expect(await list(`stationId=${s.stationId}&state=Expired`)).toEqual([]);
    expect((await http('GET', '/api/v1/commands?state=Bogus')).status).toBe(400);
  });

  it('sweep and operator routes require auth and accept an empty application/json body', async () => {
    expect((await fetch(control.url + '/api/v1/commands')).status).toBe(401);
    const res = await fetch(control.url + '/internal/commands/sweep', {
      method: 'POST',
      headers: { authorization: `Bearer ${INTERNAL_TOKEN}`, 'content-type': 'application/json' },
      body: '',
    });
    expect(res.status).toBe(200);
    const bad = await fetch(control.url + '/internal/commands/sweep', {
      method: 'POST',
      headers: { authorization: `Bearer ${INTERNAL_TOKEN}`, 'content-type': 'application/json' },
      body: '{not json',
    });
    expect(bad.status).toBe(400);
  });
});
