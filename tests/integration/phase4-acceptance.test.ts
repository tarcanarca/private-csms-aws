import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import type { InboundEventEnvelope } from '@csms/contracts';
import { createLogger } from '@csms/observability';
import { wakeupChannel, type InboundPublisher } from '@csms/messaging';
import { WakeupPublisher } from '@csms/ocpp-gateway';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestCharger, type Frame } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { REDIS_URL, connectTestRedis, type TestRedis } from '../support/redis.js';
import { SQS_ENDPOINT, createTestQueue, type TestQueue } from '../support/sqs.js';
import { BOOT_PAYLOAD, INTERNAL_TOKEN, OPERATOR_TOKEN, operator, sqsPublisher, startControl, startCoordinator, startGateway, startProcessor, type StartedCoordinator } from '../support/stack.js';
// Phase 4 gate (ADR 0008, architecture section 12): "the correct owner receives the job, a stale owner is fenced, and
// ambiguous outcomes are tracked safely", told once per OCPP version as one story with everything real in-process:
// Control + PostgreSQL, gateways A and B with Redis leases, the Coordinator (login role csms_coordinator), the
// command-work queue, the inbound queue with the Event Processor, and a simulated charger.
// The detailed cases live in phase4-delivery.test.ts (wakeups injected by hand) and phase4-coordinator.test.ts (one
// gateway); this file only checks that the parts work together.
// Story order: the stale-owner step comes BEFORE the Coordinator starts. While it runs, a Queued command is woken
// within 100 ms (outbox poll), so a command could not be held Queued for the fencing checks.
// Parity exceptions (rule E1): gateway CALL response timeout 500 ms (production 30 s) so the silent charger in the
// ambiguous step times out quickly; lease renew 100 ms (production 30 s); the Coordinator and Processor settings are
// documented on startCoordinator and startProcessor.
const TAG = 'P4ACCEPTTAG0001';
const WAIT = { timeout: 15_000, interval: 50 };
const QUIET_MS = 300;
const BOOT_201 = { reason: 'PowerUp', chargingStation: { vendorName: 'ACME', model: 'Z2' } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
interface Proto {
  label: string;
  protocol: 'ocpp1.6' | 'ocpp2.0.1';
  startAction: string;
  stopAction: string;
  boot(c: TestCharger): Promise<void>;
  /** The charger starts a session; returns the transaction reference (1.6 number, 2.0.1 string) as a string. */
  start(c: TestCharger, remoteStartId?: number): Promise<string>;
  stop(c: TestCharger, ref: string): Promise<void>;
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
    async start(c) {
      const r = await c.call('StartTransaction', { connectorId: 1, idTag: TAG, meterStart: 1000, timestamp: new Date().toISOString() });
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
    async start(c, remoteStartId) {
      const txId = `p4a-tx-${++txCounter}-${randomUUID().slice(0, 6)}`;
      const r = await c.call('TransactionEvent', {
        eventType: 'Started', seqNo: 0, timestamp: new Date().toISOString(), triggerReason: 'RemoteStart',
        transactionInfo: { transactionId: txId, chargingState: 'Charging', ...(remoteStartId !== undefined && { remoteStartId }) },
        evse: { id: 1, connectorId: 1 },
        idToken: { idToken: TAG, type: 'ISO14443' },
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
type CommandState = 'Queued' | 'Dispatched' | 'Acknowledged' | 'Indeterminate' | 'Completed' | 'Rejected' | 'Failed' | 'Expired';
describe('Phase 4 acceptance: owner, fencing and ambiguous outcomes in one story (ADR 0008)', () => {
  let db: TestDatabase;
  let inbound: TestQueue;
  let work: TestQueue;
  let redis: TestRedis;
  let control: Awaited<ReturnType<typeof startControl>>;
  let processor: ReturnType<typeof startProcessor>;
  let gwA: Awaited<ReturnType<typeof startGateway>>;
  let gwB: Awaited<ReturnType<typeof startGateway>>;
  let op: ReturnType<typeof operator>;
  let wakeups: WakeupPublisher;
  let probe: Redis; // listens on both gateways' wakeup channels
  const probed: Array<{ channel: string; message: string }> = [];
  const published: string[] = []; // every envelope a gateway put on the inbound queue
  const logLines: string[] = [];
  const ids = { a: `p4a-a-${randomUUID().slice(0, 6)}`, b: `p4a-b-${randomUUID().slice(0, 6)}` };
  let n = 0;
  const logger = createLogger(
    'acceptance',
    'debug',
    new Writable({
      write(chunk: Buffer, _enc, cb) {
        logLines.push(chunk.toString());
        cb();
      },
    }),
  );
  const capturing = (inner: InboundPublisher): InboundPublisher => ({
    publish: async (env: InboundEventEnvelope) => {
      published.push(JSON.stringify(env));
      await inner.publish(env);
    },
  });
  beforeAll(async () => {
    db = await createTestDatabase();
    inbound = await createTestQueue();
    work = await createTestQueue({ config: 'command' });
    redis = await connectTestRedis();
    control = await startControl(db.pool, { logger });
    const pub = capturing(sqsPublisher(SQS_ENDPOINT, inbound.url));
    const start = (id: string) =>
      startGateway(control.url, { gatewayInstanceId: id, commandResponseTimeoutMs: 500, leaseRenewMs: 100, leaseTtlMs: 5_000 }, { logger, publisher: pub, redis: { url: REDIS_URL, keyPrefix: redis.prefix } });
    gwA = await start(ids.a);
    gwB = await start(ids.b);
    processor = startProcessor(SQS_ENDPOINT, inbound.url, control.url);
    wakeups = new WakeupPublisher(redis.client);
    probe = new Redis(REDIS_URL);
    probe.on('message', (channel: string, message: string) => probed.push({ channel, message }));
    await probe.subscribe(wakeupChannel(ids.a), wakeupChannel(ids.b));
    op = operator(control.url);
    const d = (await (await op.call('POST', '/api/v1/drivers', { displayName: 'Phase 4 acceptance' })).json()) as { id: string };
    expect((await op.call('POST', `/api/v1/drivers/${d.id}/tags`, { idTag: TAG })).status).toBe(201);
  });
  afterAll(async () => {
    probe.disconnect();
    await processor.stop();
    await Promise.all([gwA, gwB].map((g) => g.server.stop()));
    await control.app.close();
    await work.drop();
    await inbound.drop();
    await redis.drop();
    await db.drop();
  });
  // ----- helpers -----
  const row = async (id: string) =>
    (await db.pool.query('SELECT state, matched_session_id, session_id, dispatch_payload FROM operation.remote_command WHERE id = $1', [id])).rows[0] as {
      state: CommandState; matched_session_id: string | null; session_id: string | null; dispatch_payload: unknown;
    };
  const waitState = (id: string, expected: CommandState) => vi.waitFor(async () => expect((await row(id)).state).toBe(expected), WAIT);
  const attempts = async (id: string) =>
    (await db.pool.query('SELECT outcome FROM operation.command_attempt WHERE command_id = $1 ORDER BY claimed_at', [id])).rows as Array<{ outcome: string | null }>;
  const outbox = async (id: string) =>
    (await db.pool.query("SELECT published_at, payload FROM messaging.outbox_event WHERE aggregate_id = $1 AND event_type = 'CommandRequested'", [id])).rows as Array<{
      published_at: Date | null; payload: unknown;
    }>;
  const sessionId = async (stationId: string) =>
    (await db.pool.query('SELECT id FROM session.charging_session WHERE station_id = $1 ORDER BY received_at DESC LIMIT 1', [stationId])).rows[0]!.id as string;
  const wakeupsFor = (channelOwner: string, commandId: string) =>
    probed.filter((p) => p.channel === wakeupChannel(channelOwner) && p.message.includes(commandId));
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(control.url + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID(), ...headers },
      body: JSON.stringify(body),
    });
  const operatorPost = (path: string, body: unknown) => post(path, body, { authorization: `Bearer ${OPERATOR_TOKEN}` });
  async function remoteStart(stationId: string): Promise<string> {
    const res = await operatorPost(`/api/v1/stations/${stationId}/commands/remote-start`, { idTag: TAG, connectorId: 1 });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }
  async function remoteStop(sessionDbId: string): Promise<string> {
    const res = await operatorPost(`/api/v1/sessions/${sessionDbId}/remote-stop`, {});
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }
  describe.each(PROTOS)('OCPP $label', (proto) => {
    let coord: StartedCoordinator | undefined;
    let stationId: string;
    let password: string;
    let c1: TestCharger; // the socket to A, superseded
    let c2: TestCharger; // the socket to B, current
    let old: { connectionId: string; epoch: number };
    let epoch: number;
    let startId: string; // command ids
    let stopId: string;
    let silentId: string;
    let sessionDbId: string;
    let txRef: string; // the transaction reference the charger got for the first session
    afterAll(async () => {
      c1?.ws.terminate();
      c2?.close();
      await coord?.stop();
    });
    it('step 1: the station connects to gateway A, then to gateway B; A is superseded and the epoch is bumped', async () => {
      stationId = `P4A-${++n}-${randomUUID().slice(0, 4)}`;
      ({ password } = await op.createStation(stationId));
      c1 = await TestCharger.connect(gwA.port, stationId, password, { protocols: [proto.protocol] });
      await proto.boot(c1);
      await vi.waitFor(async () => expect(await redis.client.hget(`${redis.prefix}csms:lease:{${stationId}}`, 'gatewayInstanceId')).toBe(ids.a), WAIT);
      const a = gwA.server.getConnection(stationId)!;
      old = { connectionId: a.connectionId, epoch: a.epoch! };
      c2 = await TestCharger.connect(gwB.port, stationId, password, { protocols: [proto.protocol] });
      await proto.boot(c2);
      await vi.waitFor(async () => expect(await redis.client.hget(`${redis.prefix}csms:lease:{${stationId}}`, 'gatewayInstanceId')).toBe(ids.b), WAIT);
      epoch = gwB.server.getConnection(stationId)!.epoch!;
      expect(epoch).toBe(old.epoch + 1);
      await expect(c1.closed).resolves.toEqual({ code: 4000 });
      await vi.waitFor(() => expect(gwA.server.getConnection(stationId)).toBeUndefined(), WAIT);
    });
    it('step 2: the stale owner is fenced: a forced wakeup to A and a claim with the old epoch send nothing', async () => {
      startId = await remoteStart(stationId); // the Coordinator is not running yet, so the command waits in Queued
      expect(await wakeups.publish(ids.a, { stationId, commandId: startId })).toBe(2); // gateway A and the probe
      const claim = await post(`/internal/commands/${startId}/claim`, {
        stationId, connectionId: old.connectionId, connectionEpoch: old.epoch, gatewayInstanceId: ids.a, ocppMessageId: randomUUID(),
      }, { authorization: `Bearer ${INTERNAL_TOKEN}` });
      expect(claim.status).toBe(409);
      expect(await claim.json()).toMatchObject({ error: { code: 'fenced' } });
      await sleep(QUIET_MS);
      expect(c1.serverCalls() + c2.serverCalls()).toBe(0);
      expect((await row(startId)).state).toBe('Queued');
      expect(await attempts(startId)).toEqual([]);
      expect((await outbox(startId))[0]!.published_at).toBeNull(); // still waiting for the Coordinator
    });
    it('step 3: the Coordinator publishes the job and the wakeup reaches B only; one CALL; Accepted then the session completes the command', async () => {
      coord = await startCoordinator({
        databaseUrl: db.url, controlBaseUrl: control.url, commandQueueUrl: work.url, sqsEndpoint: SQS_ENDPOINT,
        redisUrl: REDIS_URL, redisKeyPrefix: redis.prefix, logger,
      });
      const frame = await c2.next();
      expect(frame[0]).toBe(2);
      expect(frame[2]).toBe(proto.startAction);
      await waitState(startId, 'Dispatched');
      c2.respond(frame[1] as string, { status: 'Accepted' });
      await waitState(startId, 'Acknowledged'); // CommandOutcome through the inbound queue and the real Event Processor
      expect(await attempts(startId)).toEqual([{ outcome: 'Accepted' }]);
      const remoteStartId = (frame[3] as { remoteStartId?: number }).remoteStartId;
      txRef = await proto.start(c2, remoteStartId);
      await waitState(startId, 'Completed');
      const done = await row(startId);
      sessionDbId = await sessionId(stationId);
      expect(done.matched_session_id).toBe(sessionDbId);
      expect(done.dispatch_payload).toEqual({});
      await vi.waitFor(async () => {
        const d = await work.depth();
        expect(d.visible + d.inFlight).toBe(0);
      }, WAIT);
      // Only B was woken by the Coordinator; A saw only the one wakeup this test forced in step 2.
      expect(wakeupsFor(ids.b, startId).length).toBeGreaterThanOrEqual(1);
      expect(wakeupsFor(ids.a, startId)).toHaveLength(1);
      expect((await outbox(startId))[0]!.published_at).not.toBeNull();
      await sleep(QUIET_MS);
      expect(c2.serverCalls()).toBe(1);
      expect(c1.serverCalls()).toBe(0);
    });
    it('step 4: a remote stop for the session reaches B, names the right transaction, and completes on the session ending', async () => {
      stopId = await remoteStop(sessionDbId);
      const frame = await c2.next();
      expect(frame[2]).toBe(proto.stopAction);
      expect(proto.stopTarget(frame)).toBe(txRef);
      c2.respond(frame[1] as string, { status: 'Accepted' });
      await waitState(stopId, 'Acknowledged');
      await proto.stop(c2, txRef);
      await waitState(stopId, 'Completed');
      expect((await row(stopId)).session_id).toBe(sessionDbId);
      await sleep(QUIET_MS);
      expect(c2.serverCalls()).toBe(2);
      expect(c1.serverCalls()).toBe(0);
    });
    it('step 5: a charger that never replies leaves the command Indeterminate, never resent; later evidence completes it', async () => {
      silentId = await remoteStart(stationId);
      const frame = await c2.next();
      expect(frame[2]).toBe(proto.startAction);
      // no reply: the gateway times out after 500 ms and reports Timeout
      await waitState(silentId, 'Indeterminate');
      expect(await attempts(silentId)).toEqual([{ outcome: 'Timeout' }]);
      await sleep(1_500); // longer than a job retry backoff: the Coordinator must not resend
      expect(c2.serverCalls()).toBe(3);
      expect(await attempts(silentId)).toHaveLength(1);
      expect((await row(silentId)).state).toBe('Indeterminate');
      const remoteStartId = (frame[3] as { remoteStartId?: number }).remoteStartId;
      await proto.start(c2, remoteStartId); // the charger did start: the observation is the evidence
      await waitState(silentId, 'Completed');
      expect((await row(silentId)).matched_session_id).toBe(await sessionId(stationId));
      expect(c2.serverCalls()).toBe(3);
      expect(await attempts(silentId)).toHaveLength(1);
    });
    it('step 6: no raw idTag in the outbox, the command-work jobs, the inbound envelopes or the logs; both dead-letter queues are empty', async () => {
      const all = [startId, stopId, silentId];
      for (const id of all) expect(JSON.stringify((await outbox(id)).map((o) => o.payload)).toLowerCase()).not.toContain(TAG.toLowerCase());
      const jobs = coord!.jobs.filter((j) => all.some((id) => j.body.includes(id)));
      expect(jobs.length).toBeGreaterThanOrEqual(3);
      for (const j of jobs) expect(j.body.toLowerCase()).not.toContain(TAG.toLowerCase());
      expect(published.some((m) => m.includes('"CommandOutcome"'))).toBe(true);
      for (const m of published) expect(m.toLowerCase()).not.toContain(TAG.toLowerCase());
      expect(logLines.length).toBeGreaterThan(0);
      for (const l of logLines) expect(l.toLowerCase()).not.toContain(TAG.toLowerCase());
      expect(await work.peekDlq()).toEqual([]);
      expect(await inbound.peekDlq()).toEqual([]);
      await coord!.stop(); // the next protocol starts its own Coordinator after its stale-owner step
      coord = undefined;
    });
  });
});
