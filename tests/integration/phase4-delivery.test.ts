import { randomUUID } from 'node:crypto';
import type { InboundEventEnvelope } from '@csms/contracts';
import type { InboundPublisher } from '@csms/messaging';
import { WakeupPublisher, readLease } from '@csms/ocpp-gateway';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestCharger, type Frame } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { REDIS_URL, connectTestRedis, type TestRedis } from '../support/redis.js';
import { SQS_ENDPOINT, createTestQueue, type TestQueue } from '../support/sqs.js';
import { BOOT_PAYLOAD, INTERNAL_TOKEN, OPERATOR_TOKEN, operator, sqsPublisher, startControl, startGateway, startProcessor } from '../support/stack.js';

// ADR 0008, Phase 4 gate: "the correct owner receives the job, a stale owner is fenced, ambiguous outcomes are tracked safely".
// Full chain: operator HTTP API -> Control + PostgreSQL -> wakeup (Redis, acting as the Coordinator of PR 3) or the
// reconnect re-query -> gateway -> simulated charger -> CommandOutcome on SQS -> Event Processor -> Control.
// Parity exceptions (rule E1): response timeout 500 ms on the "short" gateway (production 30 s), lease renew 100 ms
// (production 30 s). Both are gateway settings, not resource configuration.

const TAG = 'P4DELIVERTAG01';
const OTHER_TAG = 'P4DELIVEROTHER2';
const WAIT = { timeout: 15_000, interval: 50 };
const QUIET_MS = 300; // how long a negative assertion ("nothing was sent") listens
const BOOT_201 = { reason: 'PowerUp', chargingStation: { vendorName: 'ACME', model: 'Z2' } };

type Gw = Awaited<ReturnType<typeof startGateway>>;
type CommandState = 'Queued' | 'Dispatched' | 'Acknowledged' | 'Indeterminate' | 'Completed' | 'Rejected' | 'Failed' | 'Expired';

interface Proto {
  label: string;
  protocol: 'ocpp1.6' | 'ocpp2.0.1';
  startAction: string;
  stopAction: string;
  boot(c: TestCharger): Promise<void>;
  /** The charger starts a session. Returns the transaction reference (1.6 number, 2.0.1 string) as a string. */
  start(c: TestCharger, o?: { connector?: number; remoteStartId?: number; remote?: boolean; tag?: string }): Promise<string>;
  stop(c: TestCharger, ref: string): Promise<void>;
  /** The transaction reference the CALL names. */
  stopTarget(frame: Frame): string;
}

let txCounter = 0;
const PROTOS: Proto[] = [
  {
    label: '1.6',
    protocol: 'ocpp1.6',
    startAction: 'RemoteStartTransaction',
    stopAction: 'RemoteStopTransaction',
    async boot(c) {
      expect((await c.call('BootNotification', BOOT_PAYLOAD))[2]).toMatchObject({ status: 'Accepted' });
    },
    async start(c, o = {}) {
      const r = await c.call('StartTransaction', { connectorId: o.connector ?? 1, idTag: o.tag ?? TAG, meterStart: 1000, timestamp: new Date().toISOString() });
      expect(r[0]).toBe(3);
      return String((r[2] as { transactionId: number }).transactionId);
    },
    async stop(c, ref) {
      const r = await c.call('StopTransaction', { transactionId: Number(ref), meterStop: 2000, timestamp: new Date().toISOString(), reason: 'Remote' });
      expect(r[0]).toBe(3);
    },
    stopTarget: (f) => String((f[3] as { transactionId: number }).transactionId),
  },
  {
    label: '2.0.1',
    protocol: 'ocpp2.0.1',
    startAction: 'RequestStartTransaction',
    stopAction: 'RequestStopTransaction',
    async boot(c) {
      expect((await c.call('BootNotification', BOOT_201))[2]).toMatchObject({ status: 'Accepted' });
    },
    async start(c, o = {}) {
      const txId = `p4-tx-${++txCounter}-${randomUUID().slice(0, 6)}`;
      const r = await c.call('TransactionEvent', {
        eventType: 'Started', seqNo: 0, timestamp: new Date().toISOString(), triggerReason: o.remote ? 'RemoteStart' : 'Authorized',
        transactionInfo: { transactionId: txId, chargingState: 'Charging', ...(o.remoteStartId !== undefined && { remoteStartId: o.remoteStartId }) },
        evse: { id: o.connector ?? 1, connectorId: 1 },
        idToken: { idToken: o.tag ?? TAG, type: 'ISO14443' },
      });
      expect(r[0]).toBe(3);
      return txId;
    },
    async stop(c, ref) {
      const r = await c.call('TransactionEvent', {
        eventType: 'Ended', seqNo: 1, timestamp: new Date().toISOString(), triggerReason: 'RemoteStop',
        transactionInfo: { transactionId: ref, chargingState: 'Idle', stoppedReason: 'Remote' },
      });
      expect(r[0]).toBe(3);
    },
    stopTarget: (f) => (f[3] as { transactionId: string }).transactionId,
  },
];

describe('Phase 4 gate: delivery of remote commands (ADR 0008)', () => {
  let db: TestDatabase;
  let queue: TestQueue;
  let redis: TestRedis;
  let control: Awaited<ReturnType<typeof startControl>>;
  let processor: ReturnType<typeof startProcessor>;
  let op: ReturnType<typeof operator>;
  let wakeups: WakeupPublisher;
  let gwA: Gw; // owner "before": notices a supersede within one renew period
  let gwSlow: Gw; // never notices a supersede during a test: still holds the old socket and epoch
  let gwB: Gw; // owner "after"
  let gwShort: Gw; // short CALL response timeout, for the ambiguous outcomes
  const published: string[] = []; // every envelope any gateway put on the inbound queue
  const ids = {
    a: `p4-a-${randomUUID().slice(0, 6)}`,
    slow: `p4-s-${randomUUID().slice(0, 6)}`,
    b: `p4-b-${randomUUID().slice(0, 6)}`,
    short: `p4-t-${randomUUID().slice(0, 6)}`,
  };
  let n = 0;

  const capturing = (inner: InboundPublisher): InboundPublisher => ({
    publish: async (env: InboundEventEnvelope) => {
      published.push(JSON.stringify(env));
      await inner.publish(env);
    },
  });

  beforeAll(async () => {
    db = await createTestDatabase();
    queue = await createTestQueue();
    redis = await connectTestRedis();
    control = await startControl(db.pool);
    const pub = capturing(sqsPublisher(SQS_ENDPOINT, queue.url));
    const redisOpts = { url: REDIS_URL, keyPrefix: redis.prefix };
    const start = (id: string, over: object) => startGateway(control.url, { gatewayInstanceId: id, ...over }, { publisher: pub, redis: redisOpts });
    gwA = await start(ids.a, { commandResponseTimeoutMs: 5_000, leaseRenewMs: 100, leaseTtlMs: 5_000 });
    gwSlow = await start(ids.slow, { commandResponseTimeoutMs: 5_000, leaseRenewMs: 30_000, leaseTtlMs: 60_000 });
    gwB = await start(ids.b, { commandResponseTimeoutMs: 5_000, leaseRenewMs: 100, leaseTtlMs: 5_000 });
    gwShort = await start(ids.short, { commandResponseTimeoutMs: 500, leaseRenewMs: 100, leaseTtlMs: 5_000 });
    processor = startProcessor(SQS_ENDPOINT, queue.url, control.url);
    wakeups = new WakeupPublisher(redis.client);
    op = operator(control.url);
    const d = (await (await op.call('POST', '/api/v1/drivers', { displayName: 'Phase 4 delivery' })).json()) as { id: string };
    for (const t of [TAG, OTHER_TAG]) expect((await op.call('POST', `/api/v1/drivers/${d.id}/tags`, { idTag: t })).status).toBe(201);
  });

  afterAll(async () => {
    await processor.stop();
    await Promise.all([gwA, gwSlow, gwB, gwShort].map((g) => g.server.stop()));
    await control.app.close();
    await queue.drop();
    await redis.drop();
    await db.drop();
  });

  // ----- helpers -----
  const lease = (stationId: string) => readLease(redis.client, stationId, redis.prefix);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const row = async (id: string) =>
    (await db.pool.query('SELECT state, matched_session_id, dispatch_payload FROM operation.remote_command WHERE id = $1', [id])).rows[0] as {
      state: CommandState; matched_session_id: string | null; dispatch_payload: unknown;
    };
  const state = async (id: string) => (await row(id)).state;
  const waitState = (id: string, expected: CommandState) => vi.waitFor(async () => expect(await state(id)).toBe(expected), WAIT);
  const attempts = async (id: string) =>
    (await db.pool.query('SELECT outcome FROM operation.command_attempt WHERE command_id = $1 ORDER BY claimed_at', [id])).rows as Array<{ outcome: string | null }>;
  const sessionId = async (stationId: string) =>
    (await db.pool.query('SELECT id FROM session.charging_session WHERE station_id = $1 ORDER BY received_at DESC LIMIT 1', [stationId])).rows[0]!.id as string;
  const epochOf = async (stationId: string) =>
    Number(((await db.pool.query('SELECT connection_epoch AS e FROM station.station WHERE station_id = $1', [stationId])).rows[0] as { e: string }).e);

  async function newStation() {
    const stationId = `P4-${++n}-${randomUUID().slice(0, 4)}`;
    const { password } = await op.createStation(stationId);
    return { stationId, password };
  }

  /** Connects, boots, and waits until the gateway holds Control's epoch (and, when Redis is up, the lease). */
  async function connect(proto: Proto, gw: Gw, gatewayInstanceId: string | null, s: { stationId: string; password: string }, o: { boot?: boolean } = {}) {
    const c = await TestCharger.connect(gw.port, s.stationId, s.password, { protocols: [proto.protocol] });
    // A station with a Queued command receives its CALL right after connecting, before any BootNotification answer.
    if (o.boot !== false) await proto.boot(c);
    await vi.waitFor(() => expect(gw.server.getConnection(s.stationId)?.epoch).toBeGreaterThan(0), WAIT);
    const handle = gw.server.getConnection(s.stationId)!;
    if (gatewayInstanceId !== null) {
      await vi.waitFor(async () => expect(await lease(s.stationId)).toMatchObject({ gatewayInstanceId, epoch: handle.epoch! }), WAIT);
    }
    return { c, connectionId: handle.connectionId, epoch: handle.epoch! };
  }

  const http = (method: string, path: string, body?: unknown) =>
    fetch(control.url + path, {
      method,
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  async function createStart(stationId: string, extra: { ttlSeconds?: number; idTag?: string } = {}): Promise<string> {
    const res = await http('POST', `/api/v1/stations/${stationId}/commands/remote-start`, { idTag: TAG, connectorId: 1, ...extra });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }
  async function createStop(sessionDbId: string): Promise<string> {
    const res = await http('POST', `/api/v1/sessions/${sessionDbId}/remote-stop`, {});
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }
  const internal = (method: string, path: string, body?: unknown) =>
    fetch(control.url + path, {
      method,
      headers: { authorization: `Bearer ${INTERNAL_TOKEN}`, 'content-type': 'application/json' },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  const sweep = async () => (await (await internal('POST', '/internal/commands/sweep')).json()) as { expired: number; indeterminate: number; failed: number };

  /** The wakeup the Coordinator (PR 3) publishes. Returns the number of subscribers that received it. */
  const wake = (gatewayInstanceId: string, stationId: string, commandId: string) => wakeups.publish(gatewayInstanceId, { stationId, commandId });

  /** Station on gateway A, then moved to gateway B. Returns both chargers and the identity of the old connection. */
  async function moveAtoB(proto: Proto, gwOld: Gw = gwA, oldId: string = ids.a) {
    const s = await newStation();
    const first = await connect(proto, gwOld, oldId, s);
    const second = await connect(proto, gwB, ids.b, s);
    expect(second.epoch).toBe(first.epoch + 1);
    return { ...s, c1: first.c, c2: second.c, old: { connectionId: first.connectionId, epoch: first.epoch }, epoch: second.epoch };
  }

  describe.each(PROTOS)('OCPP $label', (proto) => {
    // ===== 1. The correct owner receives the job =====
    describe('correct owner receives the job', () => {
      it('remote start: the wakeup to the new owner B sends exactly one CALL; Accepted -> Acknowledged; the session -> Completed', async () => {
        const s = await moveAtoB(proto);
        await expect(s.c1.closed).resolves.toEqual({ code: 4000 });
        const commandId = await createStart(s.stationId);
        expect(await wake(ids.b, s.stationId, commandId)).toBe(1);
        const frame = await s.c2.next();
        expect(frame[0]).toBe(2);
        expect(frame[2]).toBe(proto.startAction);
        expect(JSON.stringify(frame[3])).toContain(TAG);
        await waitState(commandId, 'Dispatched');
        s.c2.respond(frame[1] as string, { status: 'Accepted' });
        await waitState(commandId, 'Acknowledged'); // CommandOutcome through SQS and the real Event Processor
        expect(await attempts(commandId)).toEqual([{ outcome: 'Accepted' }]);
        const remoteStartId = (frame[3] as { remoteStartId?: number }).remoteStartId;
        if (proto.protocol === 'ocpp2.0.1') expect(remoteStartId).toEqual(expect.any(Number));
        await proto.start(s.c2, { remote: true, ...(remoteStartId !== undefined && { remoteStartId }) });
        await waitState(commandId, 'Completed');
        expect((await row(commandId)).matched_session_id).toBe(await sessionId(s.stationId));
        expect((await row(commandId)).dispatch_payload).toEqual({}); // the raw tag is scrubbed at the terminal state
        await sleep(QUIET_MS);
        expect(s.c2.serverCalls()).toBe(1);
        expect(s.c1.serverCalls()).toBe(0);
        s.c2.close();
      });

      it('remote stop: the wakeup to B sends the CALL for the right transaction; the session ending -> Completed', async () => {
        const s = await moveAtoB(proto);
        await expect(s.c1.closed).resolves.toEqual({ code: 4000 });
        const ref = await proto.start(s.c2);
        const sid = await sessionId(s.stationId);
        const commandId = await createStop(sid);
        expect(await wake(ids.b, s.stationId, commandId)).toBe(1);
        const frame = await s.c2.next();
        expect(frame[2]).toBe(proto.stopAction);
        expect(proto.stopTarget(frame)).toBe(ref);
        s.c2.respond(frame[1] as string, { status: 'Accepted' });
        await waitState(commandId, 'Acknowledged');
        await proto.stop(s.c2, ref);
        await waitState(commandId, 'Completed');
        expect((await db.pool.query('SELECT session_id FROM operation.remote_command WHERE id = $1', [commandId])).rows[0]).toEqual({ session_id: sid });
        await sleep(QUIET_MS);
        expect(s.c2.serverCalls()).toBe(1);
        expect(s.c1.serverCalls()).toBe(0);
        s.c2.close();
      });
    });

    // ===== 2. A stale owner is fenced =====
    describe('stale owner is fenced', () => {
      it('(a) a forced wakeup to the old owner A sends no CALL anywhere and the command stays Queued; B can still deliver it', async () => {
        const s = await moveAtoB(proto);
        await expect(s.c1.closed).resolves.toEqual({ code: 4000 });
        await vi.waitFor(() => expect(gwA.server.getConnection(s.stationId)).toBeUndefined(), WAIT);
        const commandId = await createStart(s.stationId);
        expect(await wake(ids.a, s.stationId, commandId)).toBe(1);
        await sleep(QUIET_MS);
        expect(s.c1.serverCalls() + s.c2.serverCalls()).toBe(0);
        expect(await state(commandId)).toBe('Queued');
        expect(await attempts(commandId)).toEqual([]);
        // Nothing was lost: the real owner still delivers it.
        await wake(ids.b, s.stationId, commandId);
        expect((await s.c2.next())[2]).toBe(proto.startAction);
        await waitState(commandId, 'Dispatched');
        s.c2.close();
      });

      it('(a2) an old owner that still holds the socket and epoch is fenced by Control; nothing is sent on either socket', async () => {
        const s = await moveAtoB(proto, gwSlow, ids.slow);
        expect(gwSlow.server.getConnection(s.stationId)?.epoch).toBe(s.old.epoch); // its renew has not run: it still thinks it owns the station
        const commandId = await createStart(s.stationId);
        expect(await wake(ids.slow, s.stationId, commandId)).toBe(1);
        await sleep(QUIET_MS);
        expect(s.c1.serverCalls() + s.c2.serverCalls()).toBe(0);
        expect(await state(commandId)).toBe('Queued');
        expect(await attempts(commandId)).toEqual([]);
        await wake(ids.b, s.stationId, commandId);
        expect((await s.c2.next())[2]).toBe(proto.startAction);
        s.c1.ws.terminate();
        s.c2.close();
      });

      it('(b) a direct claim with the old connection id and epoch gets 409 fenced and leaves no attempt row', async () => {
        const s = await moveAtoB(proto);
        const commandId = await createStart(s.stationId);
        const claim = (connectionId: string, connectionEpoch: number) =>
          internal('POST', `/internal/commands/${commandId}/claim`, {
            stationId: s.stationId, connectionId, connectionEpoch, gatewayInstanceId: ids.a, ocppMessageId: randomUUID(),
          });
        const stale = await claim(s.old.connectionId, s.old.epoch);
        expect(stale.status).toBe(409);
        expect(await stale.json()).toMatchObject({ error: { code: 'fenced' } });
        // Old connection id with the new epoch, and new connection id with the old epoch, are fenced too.
        expect((await claim(s.old.connectionId, s.epoch)).status).toBe(409);
        expect((await claim(gwB.server.getConnection(s.stationId)!.connectionId, s.old.epoch)).status).toBe(409);
        expect(await state(commandId)).toBe('Queued');
        expect(await attempts(commandId)).toEqual([]);
        expect(await epochOf(s.stationId)).toBe(s.epoch);
        s.c2.close();
      });

      it('(c) race: the claim succeeded for A, then the station reconnects to B: A gets ConnectionLost -> Indeterminate and the command is not resent to B', async () => {
        const s = await newStation();
        const first = await connect(proto, gwA, ids.a, s);
        const commandId = await createStart(s.stationId);
        await wake(ids.a, s.stationId, commandId);
        const frame = await first.c.next(); // the claim succeeded and the CALL is on the wire; the charger stays silent
        expect(frame[2]).toBe(proto.startAction);
        await waitState(commandId, 'Dispatched');
        const second = await connect(proto, gwB, ids.b, s); // epoch bump
        expect(second.epoch).toBe(first.epoch + 1);
        await expect(first.c.closed).resolves.toEqual({ code: 4000 }); // A noticed on its next renew and closed the socket
        await waitState(commandId, 'Indeterminate'); // ConnectionLost outcome via SQS and the Processor
        expect(await attempts(commandId)).toEqual([{ outcome: 'ConnectionLost' }]);
        // The re-query on B's connect found nothing Queued; a forced wakeup to B is refused as not claimable.
        await wake(ids.b, s.stationId, commandId);
        await sleep(QUIET_MS);
        expect(second.c.serverCalls()).toBe(0);
        expect(first.c.serverCalls()).toBe(1);
        expect(await state(commandId)).toBe('Indeterminate');
        expect(await attempts(commandId)).toHaveLength(1);
        second.c.close();
      });
    });

    // ===== 3. Ambiguous outcomes are tracked safely =====
    describe('ambiguous outcomes are tracked safely', () => {
      /** A station on the short-timeout gateway with one remote start delivered by wakeup; returns its CALL. */
      async function dispatched() {
        const s = await newStation();
        const conn = await connect(proto, gwShort, ids.short, s);
        const commandId = await createStart(s.stationId);
        expect(await wake(ids.short, s.stationId, commandId)).toBe(1);
        const frame = await conn.c.next();
        expect(frame[2]).toBe(proto.startAction);
        return { ...s, ...conn, commandId, frame };
      }
      const startIdOf = (frame: Frame) => (frame[3] as { remoteStartId?: number }).remoteStartId;

      it('no reply: Timeout -> Indeterminate; the matching session within the window -> Completed; one CALL only', async () => {
        const d = await dispatched();
        await waitState(d.commandId, 'Indeterminate');
        expect(await attempts(d.commandId)).toEqual([{ outcome: 'Timeout' }]);
        const rsid = startIdOf(d.frame);
        await proto.start(d.c, { remote: true, ...(rsid !== undefined && { remoteStartId: rsid }) });
        await waitState(d.commandId, 'Completed');
        expect((await row(d.commandId)).matched_session_id).toBe(await sessionId(d.stationId));
        await sleep(QUIET_MS);
        expect(d.c.serverCalls()).toBe(1);
        d.c.close();
      });

      it('no reply and no matching session: stays Indeterminate (also through a sweep) until later evidence arrives', async () => {
        const d = await dispatched();
        await waitState(d.commandId, 'Indeterminate');
        await proto.start(d.c, { tag: OTHER_TAG, connector: 2 }); // another tag: not evidence for this command
        const unrelated = await sessionId(d.stationId);
        await sleep(QUIET_MS);
        expect(await state(d.commandId)).toBe('Indeterminate');
        expect((await row(d.commandId)).matched_session_id).toBeNull();
        await sweep();
        expect(await state(d.commandId)).toBe('Indeterminate');
        const rsid = startIdOf(d.frame);
        await proto.start(d.c, { connector: 1, remote: true, ...(rsid !== undefined && { remoteStartId: rsid }) });
        await waitState(d.commandId, 'Completed');
        const matched = (await row(d.commandId)).matched_session_id;
        expect(matched).not.toBe(unrelated);
        expect(matched).toBe(await sessionId(d.stationId));
        expect(d.c.serverCalls()).toBe(1);
        d.c.close();
      });

      // Needs the 2.0.1 adapter to forward transactionInfo.remoteStartId (matching by remoteStartId, ADR 0008 D5b).
      it('a start with the same tag but another connector (1.6) / another remoteStartId (2.0.1) does not complete the command', async () => {
        const d = await dispatched();
        await waitState(d.commandId, 'Indeterminate');
        const rsid = startIdOf(d.frame);
        await proto.start(d.c, { connector: 2, remote: true, ...(rsid !== undefined && { remoteStartId: rsid + 1000 }) });
        await sleep(QUIET_MS);
        expect(await state(d.commandId)).toBe('Indeterminate');
        d.c.close();
      });

      it('socket drop after the send: ConnectionLost -> Indeterminate; a reconnect does not resend', async () => {
        const d = await dispatched();
        d.c.ws.terminate();
        await waitState(d.commandId, 'Indeterminate');
        expect(await attempts(d.commandId)).toEqual([{ outcome: 'ConnectionLost' }]);
        const again = await connect(proto, gwShort, ids.short, { stationId: d.stationId, password: d.password });
        await sleep(QUIET_MS);
        expect(again.c.serverCalls()).toBe(0);
        expect(d.c.serverCalls()).toBe(1);
        expect(await state(d.commandId)).toBe('Indeterminate');
        again.c.close();
      });

      it('invalid response: InvalidResponse -> Indeterminate, no resend', async () => {
        const d = await dispatched();
        d.c.respond(d.frame[1] as string, { unexpected: 'shape' });
        await waitState(d.commandId, 'Indeterminate');
        expect(await attempts(d.commandId)).toEqual([{ outcome: 'InvalidResponse' }]);
        await sleep(QUIET_MS);
        expect(d.c.serverCalls()).toBe(1);
        d.c.close();
      });

      it('CALLERROR -> Failed, no resend', async () => {
        const d = await dispatched();
        d.c.respondError(d.frame[1] as string, 'NotSupported', 'no remote start here');
        await waitState(d.commandId, 'Failed');
        expect(await attempts(d.commandId)).toEqual([{ outcome: 'CallError' }]);
        expect((await row(d.commandId)).dispatch_payload).toEqual({});
        await sleep(QUIET_MS);
        expect(d.c.serverCalls()).toBe(1);
        d.c.close();
      });

      it('Rejected -> Rejected, no resend', async () => {
        const d = await dispatched();
        d.c.respond(d.frame[1] as string, { status: 'Rejected' });
        await waitState(d.commandId, 'Rejected');
        expect(await attempts(d.commandId)).toEqual([{ outcome: 'Rejected' }]);
        expect((await row(d.commandId)).dispatch_payload).toEqual({});
        await sleep(QUIET_MS);
        expect(d.c.serverCalls()).toBe(1);
        d.c.close();
      });
    });

    // ===== 4. Offline, then reconnect =====
    describe('offline then reconnect', () => {
      it('a command created while the station is offline stays Queued and is delivered once on reconnect (re-query, no wakeup)', async () => {
        const s = await newStation();
        const commandId = await createStart(s.stationId);
        await sleep(QUIET_MS);
        expect(await state(commandId)).toBe('Queued');
        const conn = await connect(proto, gwB, ids.b, s, { boot: false });
        const frame = await conn.c.next();
        expect(frame[2]).toBe(proto.startAction);
        conn.c.respond(frame[1] as string, { status: 'Accepted' });
        await waitState(commandId, 'Acknowledged');
        // A further reconnect does not deliver it again.
        conn.c.close();
        await vi.waitFor(async () => expect(await lease(s.stationId)).toBeNull(), WAIT);
        const again = await connect(proto, gwB, ids.b, s);
        await sleep(QUIET_MS);
        expect(again.c.serverCalls()).toBe(0);
        expect(conn.c.serverCalls()).toBe(1);
        expect(await attempts(commandId)).toHaveLength(1);
        again.c.close();
      });

      it('a command past its TTL is never sent: not claimed on reconnect, Expired by the sweep, still not sent afterwards', async () => {
        const s = await newStation();
        const expired = await createStart(s.stationId, { ttlSeconds: 30 });
        const fresh = await createStart(s.stationId, { idTag: OTHER_TAG }); // one live start per station and tag
        await db.pool.query("UPDATE operation.remote_command SET expires_at = now() - interval '1 minute' WHERE id = $1", [expired]);
        // Before the sweep: the expired command is still Queued but the claim refuses it; the backlog continues with the fresh one.
        const conn = await connect(proto, gwB, ids.b, s, { boot: false });
        const frame = await conn.c.next();
        expect(frame[2]).toBe(proto.startAction);
        await waitState(fresh, 'Dispatched');
        conn.c.respond(frame[1] as string, { status: 'Accepted' });
        await waitState(fresh, 'Acknowledged');
        await sleep(QUIET_MS);
        expect(conn.c.serverCalls()).toBe(1);
        expect(await state(expired)).toBe('Queued');
        expect(await attempts(expired)).toEqual([]);
        // The sweep expires it; a wakeup and another reconnect still send nothing.
        const swept = await sweep();
        expect(swept.expired).toBeGreaterThanOrEqual(1);
        expect(await row(expired)).toMatchObject({ state: 'Expired', dispatch_payload: {} });
        await wake(ids.b, s.stationId, expired);
        conn.c.close();
        await vi.waitFor(async () => expect(await lease(s.stationId)).toBeNull(), WAIT);
        const again = await connect(proto, gwB, ids.b, s);
        await sleep(QUIET_MS);
        expect(again.c.serverCalls()).toBe(0);
        expect(conn.c.serverCalls()).toBe(1);
        expect(await state(expired)).toBe('Expired');
        expect(await attempts(expired)).toEqual([]);
        again.c.close();
      });
    });

    // ===== Regression: the operator's EVSE target must reach the wire (or be refused), never be dropped =====
    describe('evseId in the remote start request', () => {
      it(
        proto.protocol === 'ocpp2.0.1'
          ? 'the CALL carries the evseId the operator asked for, and the stored command keeps it'
          : 'an evseId is refused with 422 unsupported_target and no command is stored',
        async () => {
          const s = await newStation();
          const { c } = await connect(proto, gwA, ids.a, s);
          const res = await http('POST', `/api/v1/stations/${s.stationId}/commands/remote-start`, { idTag: TAG, evseId: 2 });
          if (proto.protocol === 'ocpp1.6') {
            expect(res.status).toBe(422);
            expect(await res.json()).toMatchObject({ error: { code: 'unsupported_target' } });
            expect((await db.pool.query('SELECT 1 FROM operation.remote_command WHERE station_id = $1', [s.stationId])).rowCount).toBe(0);
            c.close();
            return;
          }
          expect(res.status).toBe(201);
          const commandId = ((await res.json()) as { id: string }).id;
          expect((await db.pool.query('SELECT evse_id FROM operation.remote_command WHERE id = $1', [commandId])).rows[0]).toEqual({ evse_id: 2 });
          expect(await wake(ids.a, s.stationId, commandId)).toBe(1);
          const frame = await c.next();
          expect(frame[2]).toBe(proto.startAction);
          expect(frame[3]).toMatchObject({ evseId: 2 });
          c.close();
        },
      );
    });
    // ===== 5. Redis down =====
    describe('Redis down', () => {
      it('a gateway with an unreachable Redis still sets the epoch and delivers the queued command; the outcome completes the chain', async () => {
        const id = `p4-down-${randomUUID().slice(0, 6)}`;
        const down = await startGateway(
          control.url,
          { commandResponseTimeoutMs: 5_000, gatewayInstanceId: id, redisCommandTimeoutMs: 200, leaseRenewMs: 100, leaseTtlMs: 5_000 },
          { publisher: capturing(sqsPublisher(SQS_ENDPOINT, queue.url)), redis: { url: 'redis://127.0.0.1:1', keyPrefix: redis.prefix } },
        );
        try {
          const s = await newStation();
          const commandId = await createStart(s.stationId);
          const conn = await connect(proto, down, null, s, { boot: false }); // no lease can exist
          expect(conn.epoch).toBe(await epochOf(s.stationId));
          const frame = await conn.c.next(5_000);
          expect(frame[2]).toBe(proto.startAction);
          conn.c.respond(frame[1] as string, { status: 'Accepted' });
          await waitState(commandId, 'Acknowledged');
          const rsid = startIdOfFrame(frame);
          await proto.start(conn.c, { remote: true, ...(rsid !== undefined && { remoteStartId: rsid }) });
          await waitState(commandId, 'Completed');
          expect(conn.c.serverCalls()).toBe(1);
          expect(await lease(s.stationId)).toBeNull();
          conn.c.close();
        } finally {
          await down.server.stop();
        }
      });
    });
  });

  // ===== Across the cases =====
  it('the raw idTag is in no inbound-queue envelope, no outbox payload, and nothing sits in the dead-letter queue', async () => {
    expect(published.length).toBeGreaterThan(0);
    expect(published.some((m) => m.includes('"CommandOutcome"'))).toBe(true);
    for (const m of published) expect(m.toLowerCase()).not.toContain(TAG.toLowerCase());
    const events = (await db.pool.query('SELECT event_type, payload FROM messaging.outbox_event')).rows as Array<{ event_type: string }>;
    expect(events.some((e) => e.event_type === 'CommandRequested')).toBe(true); // not vacuous
    const outbox = JSON.stringify(events).toLowerCase();
    expect(outbox).not.toContain(TAG.toLowerCase());
    // The tag stays recoverable from the CALLs only (checked per case above) and from no queued message.
    expect(await queue.peekDlq()).toEqual([]);
    // The raw tag is scrubbed from every terminal command.
    const left = (
      await db.pool.query("SELECT count(*)::int AS n FROM operation.remote_command WHERE state IN ('Completed','Rejected','Failed','Expired') AND dispatch_payload::text ILIKE $1", [`%${TAG}%`])
    ).rows[0] as { n: number };
    expect(left.n).toBe(0);
  });
});

function startIdOfFrame(frame: Frame): number | undefined {
  return (frame[3] as { remoteStartId?: number }).remoteStartId;
}
