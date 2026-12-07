import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestCharger } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { faultyPool, switchableProxy, tcpProxy } from '../support/faults.js';
import { REDIS_URL, connectTestRedis, type TestRedis } from '../support/redis.js';
import { SQS_ENDPOINT, createTestQueue, type TestQueue } from '../support/sqs.js';
import { BOOT_PAYLOAD, OPERATOR_TOKEN, operator, sqsPublisher, startControl, startCoordinator, startGateway, startProcessor, type StartedCoordinator } from '../support/stack.js';
// Phase 4 failure paths of the Command Reconciliation Coordinator (ADR 0008), against the real Coordinator classes,
// Control, a gateway with a Redis lease, the Event Processor, PostgreSQL, ElasticMQ and Redis. OCPP 1.6 only: the
// faults sit below the protocol, which phase4-coordinator.test.ts and phase4-delivery.test.ts cover for both versions.
// Faults: faultyPool (COMMIT fails), tcpProxy (Redis unreachable, the shared docker Redis is never stopped) and
// switchableProxy (Control answers 503). Each affects the Coordinator only: the gateway talks to Redis and Control directly.
// Parity exceptions (rule E1): see startCoordinator in tests/support/stack.ts (outbox poll 100 ms, sweep 200 ms, job retry
// backoff 1 s). Outages are kept to about two job retries, because the production redrive policy moves a job to the
// dead-letter queue on its fifth receive.
const TAG = 'P4FAULTTAG00001';
const WAIT = { timeout: 15_000, interval: 50 };
const QUIET_MS = 300;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
describe('Phase 4 Coordinator failure paths', () => {
  let db: TestDatabase;
  let inbound: TestQueue;
  let redis: TestRedis;
  let control: Awaited<ReturnType<typeof startControl>>;
  let processor: ReturnType<typeof startProcessor>;
  let gw: Awaited<ReturnType<typeof startGateway>>;
  let op: ReturnType<typeof operator>;
  const gatewayInstanceId = `p4f-${randomUUID().slice(0, 8)}`;
  const queues: TestQueue[] = [];
  const open: Array<() => Promise<void> | void> = [];
  let n = 0;
  beforeAll(async () => {
    db = await createTestDatabase();
    inbound = await createTestQueue();
    redis = await connectTestRedis();
    control = await startControl(db.pool);
    gw = await startGateway(
      control.url,
      { gatewayInstanceId, commandResponseTimeoutMs: 30_000, leaseRenewMs: 100, leaseTtlMs: 5_000 },
      { publisher: sqsPublisher(SQS_ENDPOINT, inbound.url), redis: { url: REDIS_URL, keyPrefix: redis.prefix } },
    );
    processor = startProcessor(SQS_ENDPOINT, inbound.url, control.url);
    op = operator(control.url);
    const d = (await (await op.call('POST', '/api/v1/drivers', { displayName: 'Phase 4 faults' })).json()) as { id: string };
    expect((await op.call('POST', `/api/v1/drivers/${d.id}/tags`, { idTag: TAG })).status).toBe(201);
  });
  // Every Coordinator reads the whole outbox, so one left running would publish the next test's commands to its own queue.
  afterEach(async () => {
    while (open.length > 0) await open.pop()!();
  });
  afterAll(async () => {
    await processor.stop();
    await gw.server.stop();
    await control.app.close();
    for (const q of queues) await q.drop();
    await inbound.drop();
    await redis.drop();
    await db.drop();
  });
  // ----- helpers -----
  /** A command-work queue per test, so receive counts and depth of one test do not leak into another. */
  async function workQueue(): Promise<TestQueue> {
    const q = await createTestQueue({ config: 'command' });
    queues.push(q);
    return q;
  }
  const baseCoordinator = (work: TestQueue, over: Partial<Parameters<typeof startCoordinator>[0]> = {}) =>
    startCoordinator({
      databaseUrl: db.url, controlBaseUrl: control.url, commandQueueUrl: work.url, sqsEndpoint: SQS_ENDPOINT,
      redisUrl: REDIS_URL, redisKeyPrefix: redis.prefix, ...over,
    });
  const row = async (id: string) =>
    (await db.pool.query('SELECT state FROM operation.remote_command WHERE id = $1', [id])).rows[0] as { state: string };
  const waitState = (id: string, expected: string) => vi.waitFor(async () => expect((await row(id)).state).toBe(expected), WAIT);
  const attempts = async (id: string) =>
    (await db.pool.query('SELECT outcome FROM operation.command_attempt WHERE command_id = $1 ORDER BY claimed_at', [id])).rows as Array<{ outcome: string | null }>;
  const published = async (id: string) =>
    (await db.pool.query("SELECT published_at FROM messaging.outbox_event WHERE aggregate_id = $1 AND event_type = 'CommandRequested'", [id])).rows[0]!.published_at as Date | null;
  const receives = (coord: StartedCoordinator, commandId: string) => Math.max(0, ...coord.jobs.filter((j) => j.body.includes(commandId)).map((j) => j.meta.receiveCount));
  const drained = (work: TestQueue) =>
    vi.waitFor(async () => {
      const d = await work.depth();
      expect(d.visible + d.inFlight).toBe(0);
    }, WAIT);
  const createStart = async (stationId: string, extra: { ttlSeconds?: number } = {}): Promise<string> => {
    const res = await fetch(`${control.url}/api/v1/stations/${stationId}/commands/remote-start`, {
      method: 'POST',
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ idTag: TAG, connectorId: 1, ...extra }),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };
  const expireNow = (commandId: string) =>
    db.pool.query("UPDATE operation.remote_command SET expires_at = now() - interval '1 minute' WHERE id = $1", [commandId]);
  async function newStation() {
    const stationId = `P4F-${++n}-${randomUUID().slice(0, 4)}`;
    const { password } = await op.createStation(stationId);
    return { stationId, password };
  }
  const leaseOwner = (stationId: string) => redis.client.hget(`${redis.prefix}csms:lease:{${stationId}}`, 'gatewayInstanceId');
  async function connect(s: { stationId: string; password: string }, o: { boot?: boolean } = {}) {
    const c = await TestCharger.connect(gw.port, s.stationId, s.password);
    if (o.boot !== false) expect((await c.call('BootNotification', BOOT_PAYLOAD))[2]).toMatchObject({ status: 'Accepted' });
    await vi.waitFor(() => expect(gw.server.getConnection(s.stationId)?.epoch).toBeGreaterThan(0), WAIT);
    await vi.waitFor(async () => expect(await leaseOwner(s.stationId)).toBe(gatewayInstanceId), WAIT);
    return c;
  }
  const accept = async (c: TestCharger, commandId: string) => {
    const frame = await c.next(WAIT.timeout);
    expect(frame[2]).toBe('RemoteStartTransaction');
    c.respond(frame[1] as string, { status: 'Accepted' });
    await waitState(commandId, 'Acknowledged');
  };
  // RELIABILITY: Coordinator crashes between SendMessageBatch and the published_at commit
  it('Coordinator killed after SendMessageBatch and before COMMIT: the row stays unpublished, the queue holds duplicate jobs, a fresh Coordinator gives one attempt and one CALL, nothing is lost', async () => {
    const work = await workQueue();
    const s = await newStation();
    const c = await connect(s);
    const commandId = await createStart(s.stationId);
    // The first process: only the outbox loop, and COMMIT fails after the batch was sent (what a kill at that point leaves behind).
    const dying = await baseCoordinator(work, {
      loops: ['outbox'],
      wrapPool: (p) => {
        const f = faultyPool(p);
        f.faults.commitFails = true;
        return f.pool;
      },
    });
    open.push(() => dying.stop());
    await vi.waitFor(async () => expect((await work.depth()).visible).toBeGreaterThanOrEqual(2), WAIT); // sent more than once: every poll resends
    await dying.stop();
    const left = await work.depth();
    expect(await published(commandId)).toBeNull(); // the transaction rolled back: nothing recorded as published
    expect(left.visible).toBeGreaterThanOrEqual(2); // the jobs survive the process
    expect(c.serverCalls()).toBe(0);
    expect((await row(commandId)).state).toBe('Queued');
    // The replacement process publishes the row again and works through every duplicate.
    const fresh = await baseCoordinator(work);
    open.push(() => fresh.stop());
    await accept(c, commandId);
    await vi.waitFor(async () => expect(await published(commandId)).not.toBeNull(), WAIT);
    await drained(work);
    const seen = new Set(fresh.jobs.filter((j) => j.body.includes(commandId)).map((j) => j.meta.messageId));
    expect(seen.size).toBeGreaterThanOrEqual(left.visible); // the fresh Coordinator received the old jobs and its own
    await sleep(QUIET_MS);
    expect(await attempts(commandId)).toEqual([{ outcome: 'Accepted' }]);
    expect(c.serverCalls()).toBe(1);
    expect(await work.peekDlq()).toEqual([]);
    c.close();
  });
  // RELIABILITY: Redis down at the Coordinator
  it('Redis unreachable for the Coordinator: the job is retried, the outbox still publishes and the sweep still expires; when Redis returns the job is delivered without operator action', async () => {
    const work = await workQueue();
    const upstream = new URL(REDIS_URL);
    const proxy = await tcpProxy(upstream.hostname, Number(upstream.port));
    open.push(() => proxy.close());
    const coord = await baseCoordinator(work, { redisUrl: `redis://${proxy.host}:${proxy.port}` });
    open.push(() => coord.stop());
    const online = await newStation();
    const c = await connect(online);
    await vi.waitFor(() => expect(proxy.connections()).toBeGreaterThan(0), WAIT); // the Coordinator's Redis client is connected through the proxy
    proxy.setDown(true);
    const stuck = await createStart(online.stationId); // the owner is online, but the Coordinator cannot read the lease
    const offline = await newStation();
    const meanwhile = await createStart(offline.stationId); // created during the outage
    const aging = await createStart((await newStation()).stationId, { ttlSeconds: 30 });
    await expireNow(aging);
    // The job is retried (receive count rises), nothing is sent, and the other loops keep working.
    await vi.waitFor(() => expect(receives(coord, stuck)).toBeGreaterThanOrEqual(2), WAIT);
    await vi.waitFor(async () => expect(await published(meanwhile)).not.toBeNull(), WAIT);
    await waitState(aging, 'Expired');
    expect(await published(stuck)).not.toBeNull();
    expect((await row(stuck)).state).toBe('Queued');
    expect(c.serverCalls()).toBe(0);
    // Redis comes back: the next retry reads the lease, wakes the gateway and the CALL arrives.
    proxy.setDown(false);
    await accept(c, stuck);
    await drained(work); // the job for the offline station is acked once a lease read succeeds and finds none
    expect(c.serverCalls()).toBe(1);
    expect(await attempts(stuck)).toEqual([{ outcome: 'Accepted' }]);
    expect((await row(meanwhile)).state).toBe('Queued'); // its station is still offline; a reconnect would deliver it
    expect(await work.peekDlq()).toEqual([]);
    c.close();
  });
  // RELIABILITY: gateway wakeup is a hint (Redis Pub/Sub does not store messages)
  it('a gateway that never received the wakeup delivers the Queued command on reconnect, once', async () => {
    const s = await newStation();
    const c1 = await connect(s);
    const commandId = await createStart(s.stationId); // no Coordinator runs: no wakeup is ever published
    await sleep(QUIET_MS);
    expect((await row(commandId)).state).toBe('Queued');
    expect(c1.serverCalls()).toBe(0);
    c1.close();
    await vi.waitFor(async () => expect(await leaseOwner(s.stationId)).toBeNull(), WAIT);
    const c2 = await connect(s, { boot: false }); // the gateway lists Queued commands after the connection
    await accept(c2, commandId);
    c2.close();
    await vi.waitFor(async () => expect(await leaseOwner(s.stationId)).toBeNull(), WAIT);
    const c3 = await connect(s);
    await sleep(QUIET_MS);
    expect(c2.serverCalls()).toBe(1);
    expect(c3.serverCalls()).toBe(0);
    expect(await attempts(commandId)).toHaveLength(1);
    c3.close();
  });
  // RELIABILITY: Control unavailable for the Coordinator
  it('Control unreachable for the Coordinator: the job is retried, the outbox still publishes, the sweep is retried on the next tick; everything proceeds after recovery', async () => {
    const work = await workQueue();
    const proxy = await switchableProxy(control.url);
    open.push(() => proxy.close());
    const coord = await baseCoordinator(work, { controlBaseUrl: proxy.url });
    open.push(() => coord.stop());
    const online = await newStation();
    const c = await connect(online);
    proxy.setDown(true);
    const hitsBefore = proxy.hits();
    const stuck = await createStart(online.stationId);
    const meanwhile = await createStart((await newStation()).stationId); // created during the outage
    const aging = await createStart((await newStation()).stationId, { ttlSeconds: 30 });
    await expireNow(aging);
    await vi.waitFor(() => expect(receives(coord, stuck)).toBeGreaterThanOrEqual(2), WAIT);
    await vi.waitFor(async () => expect(await published(meanwhile)).not.toBeNull(), WAIT);
    expect(proxy.hits()).toBeGreaterThan(hitsBefore + 2); // job reads and sweeps kept trying
    expect((await row(aging)).state).toBe('Queued'); // no sweep got through
    expect((await row(stuck)).state).toBe('Queued');
    expect(c.serverCalls()).toBe(0);
    proxy.setDown(false);
    await accept(c, stuck);
    await waitState(aging, 'Expired');
    await drained(work);
    expect(c.serverCalls()).toBe(1);
    expect(await attempts(stuck)).toEqual([{ outcome: 'Accepted' }]);
    expect(await work.peekDlq()).toEqual([]);
    c.close();
  });
});
