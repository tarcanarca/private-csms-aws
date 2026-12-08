import { randomUUID } from 'node:crypto';
import { SendMessageCommand } from '@aws-sdk/client-sqs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestCharger } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { REDIS_URL, connectTestRedis, type TestRedis } from '../support/redis.js';
import { SQS_ENDPOINT, createTestQueue, type TestQueue } from '../support/sqs.js';
import { BOOT_PAYLOAD, OPERATOR_TOKEN, operator, sqsPublisher, startControl, startCoordinator, startGateway, startProcessor, type StartedCoordinator } from '../support/stack.js';

// ADR 0008, PR 3: the real Coordinator (outbox publisher, job consumer, sweep) in-process, with the real Control,
// gateway, Event Processor, PostgreSQL (Coordinator logged in as csms_coordinator), ElasticMQ and Redis.
// Parity exceptions (rule E1): see startCoordinator in tests/support/stack.ts. Control's stale-dispatch threshold is
// 2 s (production: response timeout + 30 s) so the sweep test finishes quickly; it is a Control setting, not a resource.

const TAG = 'P4COORDTAG0001';
const WAIT = { timeout: 15_000, interval: 50 };
const QUIET_MS = 300;
const BOOT_201 = { reason: 'PowerUp', chargingStation: { vendorName: 'ACME', model: 'Z2' } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PROTOS = [
  { label: '1.6', protocol: 'ocpp1.6', startAction: 'RemoteStartTransaction', bootPayload: BOOT_PAYLOAD },
  { label: '2.0.1', protocol: 'ocpp2.0.1', startAction: 'RequestStartTransaction', bootPayload: BOOT_201 },
] as const;
type Proto = (typeof PROTOS)[number];

describe('Phase 4: Command Reconciliation Coordinator (ADR 0008)', () => {
  let db: TestDatabase;
  let inbound: TestQueue;
  let work: TestQueue;
  let redis: TestRedis;
  let control: Awaited<ReturnType<typeof startControl>>;
  let processor: ReturnType<typeof startProcessor>;
  let gw: Awaited<ReturnType<typeof startGateway>>;
  let coord: StartedCoordinator;
  let op: ReturnType<typeof operator>;
  const gatewayInstanceId = `p4c-${randomUUID().slice(0, 8)}`;
  let n = 0;

  beforeAll(async () => {
    db = await createTestDatabase();
    inbound = await createTestQueue();
    work = await createTestQueue({ config: 'command' });
    redis = await connectTestRedis();
    control = await startControl(db.pool, { commandTimings: { staleDispatchThresholdMs: 2_000 } });
    gw = await startGateway(
      control.url,
      { gatewayInstanceId, commandResponseTimeoutMs: 30_000, leaseRenewMs: 100, leaseTtlMs: 5_000 },
      { publisher: sqsPublisher(SQS_ENDPOINT, inbound.url), redis: { url: REDIS_URL, keyPrefix: redis.prefix } },
    );
    processor = startProcessor(SQS_ENDPOINT, inbound.url, control.url);
    coord = await startCoordinator({
      databaseUrl: db.url,
      controlBaseUrl: control.url,
      commandQueueUrl: work.url,
      sqsEndpoint: SQS_ENDPOINT,
      redisUrl: REDIS_URL,
      redisKeyPrefix: redis.prefix,
    });
    op = operator(control.url);
    const d = (await (await op.call('POST', '/api/v1/drivers', { displayName: 'Phase 4 coordinator' })).json()) as { id: string };
    expect((await op.call('POST', `/api/v1/drivers/${d.id}/tags`, { idTag: TAG })).status).toBe(201);
  });

  afterAll(async () => {
    await coord.stop();
    await processor.stop();
    await gw.server.stop();
    await control.app.close();
    await work.drop();
    await inbound.drop();
    await redis.drop();
    await db.drop();
  });

  // ----- helpers -----
  const row = async (id: string) =>
    (await db.pool.query('SELECT state FROM operation.remote_command WHERE id = $1', [id])).rows[0] as { state: string };
  const waitState = (id: string, expected: string) => vi.waitFor(async () => expect((await row(id)).state).toBe(expected), WAIT);
  const attempts = async (id: string) =>
    (await db.pool.query('SELECT outcome FROM operation.command_attempt WHERE command_id = $1 ORDER BY claimed_at', [id])).rows as Array<{ outcome: string | null }>;
  const outbox = async (id: string) =>
    (await db.pool.query("SELECT id, published_at, payload FROM messaging.outbox_event WHERE aggregate_id = $1 AND event_type = 'CommandRequested'", [id])).rows as Array<{
      id: string; published_at: Date | null; payload: Record<string, unknown>;
    }>;
  const jobsFor = (commandId: string) => coord.jobs.filter((j) => j.body.includes(commandId));
  /** Waits until the command-work queue has no visible and no in-flight message. */
  const drained = () =>
    vi.waitFor(async () => {
      const d = await work.depth();
      expect(d.visible + d.inFlight).toBe(0);
    }, WAIT);
  const http = (method: string, path: string, body?: unknown) =>
    fetch(control.url + path, {
      method,
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  async function createStart(stationId: string, extra: { ttlSeconds?: number } = {}): Promise<string> {
    const res = await http('POST', `/api/v1/stations/${stationId}/commands/remote-start`, { idTag: TAG, connectorId: 1, ...extra });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }
  async function newStation() {
    const stationId = `P4C-${++n}-${randomUUID().slice(0, 4)}`;
    const { password } = await op.createStation(stationId);
    return { stationId, password };
  }
  /** Connects (optionally boots) and waits for the gateway's epoch and the Redis lease the Coordinator reads. */
  async function connect(proto: Proto, s: { stationId: string; password: string }, o: { boot?: boolean } = {}) {
    const c = await TestCharger.connect(gw.port, s.stationId, s.password, { protocols: [proto.protocol] });
    if (o.boot !== false) expect((await c.call('BootNotification', proto.bootPayload))[2]).toMatchObject({ status: 'Accepted' });
    await vi.waitFor(() => expect(gw.server.getConnection(s.stationId)?.epoch).toBeGreaterThan(0), WAIT);
    await vi.waitFor(async () => expect(await redis.client.hget(`${redis.prefix}csms:lease:{${s.stationId}}`, 'gatewayInstanceId')).toBe(gatewayInstanceId), WAIT);
    return c;
  }

  describe('role isolation at runtime', () => {
    it('the Coordinator pool is the csms_coordinator login role: it reads the outbox and nothing else', async () => {
      expect((await coord.pool.query('SELECT current_user AS u')).rows[0]).toEqual({ u: 'csms_coordinator' });
      await expect(coord.pool.query('SELECT count(*) FROM messaging.outbox_event')).resolves.toBeTruthy();
      await expect(coord.pool.query('SELECT 1 FROM operation.remote_command')).rejects.toThrow(/permission denied/);
      await expect(coord.pool.query('SELECT 1 FROM station.station')).rejects.toThrow(/permission denied/);
      await expect(coord.pool.query('DELETE FROM messaging.outbox_event')).rejects.toThrow(/permission denied/);
      // The end-to-end tests below prove the publisher works with this role.
    });
  });

  describe.each(PROTOS)('OCPP $label', (proto) => {
    it('happy path: outbox row published once (commandId only), job wakes the owner, one CALL, Acknowledged, the job retry stops', async () => {
      const s = await newStation();
      const c = await connect(proto, s);
      const commandId = await createStart(s.stationId);

      const frame = await c.next();
      expect(frame[0]).toBe(2);
      expect(frame[2]).toBe(proto.startAction);
      c.respond(frame[1] as string, { status: 'Accepted' });
      await waitState(commandId, 'Acknowledged');

      // The publisher sends to SQS first and marks published_at in the same transaction afterwards, so
      // the command can reach Acknowledged before the mark commits. Wait for it instead of reading once.
      await vi.waitFor(async () => expect((await outbox(commandId))[0]!.published_at).not.toBeNull(), WAIT);
      const rows = await outbox(commandId);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.published_at).not.toBeNull();
      expect(JSON.stringify(rows[0]!.payload)).not.toContain(TAG);

      // The job retries until the command has left Queued, then is acked and deleted.
      await drained();
      const jobs = jobsFor(commandId);
      expect(new Set(jobs.map((j) => j.meta.messageId)).size).toBe(1); // exactly one SQS message
      expect(jobs.length).toBeGreaterThanOrEqual(2); // wakeup + retry, then the ack
      expect(JSON.parse(jobs[0]!.body)).toEqual({ commandId, stationId: s.stationId, commandType: expect.any(String), createdAt: expect.any(String) });
      expect(jobs.every((j) => !j.body.includes(TAG) && !/idTag/i.test(j.body))).toBe(true);
      const seen = jobsFor(commandId).length;
      await sleep(1_500); // longer than one retry backoff (1 s)
      expect(jobsFor(commandId)).toHaveLength(seen); // retry stopped
      expect(c.serverCalls()).toBe(1);
      expect(await attempts(commandId)).toEqual([{ outcome: 'Accepted' }]);
      c.close();
    });

    it('duplicate publication gives one attempt: duplicate messages and a republished outbox row send one CALL', async () => {
      const s = await newStation();
      const c = await connect(proto, s);
      const commandId = await createStart(s.stationId);
      const ids = () => new Set(jobsFor(commandId).map((j) => j.meta.messageId));
      // Two more copies of the same job while the first is being processed.
      await vi.waitFor(async () => expect((await outbox(commandId))[0]!.published_at).not.toBeNull(), WAIT);
      const [ob] = await outbox(commandId);
      for (let i = 0; i < 2; i++) {
        await work.client.send(new SendMessageCommand({ QueueUrl: work.url, MessageBody: JSON.stringify(ob!.payload) }));
      }
      // Crash window: the row was sent but not marked. The publisher sends it again.
      await db.pool.query('UPDATE messaging.outbox_event SET published_at = NULL WHERE id = $1', [ob!.id]);
      await vi.waitFor(() => expect(ids().size).toBe(4), WAIT);
      await vi.waitFor(async () => expect((await outbox(commandId))[0]!.published_at).not.toBeNull(), WAIT);

      const frame = await c.next();
      expect(frame[2]).toBe(proto.startAction);
      c.respond(frame[1] as string, { status: 'Accepted' });
      await waitState(commandId, 'Acknowledged');
      await drained();
      await sleep(QUIET_MS);
      expect(await attempts(commandId)).toHaveLength(1);
      expect(c.serverCalls()).toBe(1);
      c.close();
    });

    it('offline then reconnect within the TTL: the job acks without a lease, the command stays Queued, the reconnect delivers it once', async () => {
      const s = await newStation();
      const commandId = await createStart(s.stationId);
      await vi.waitFor(async () => expect((await outbox(commandId))[0]!.published_at).not.toBeNull(), WAIT);
      await vi.waitFor(() => expect(jobsFor(commandId)).toHaveLength(1), WAIT);
      await drained(); // no lease: acked, not retried
      expect(jobsFor(commandId)).toHaveLength(1);
      expect((await row(commandId)).state).toBe('Queued');
      expect(await attempts(commandId)).toEqual([]);

      const c = await connect(proto, s, { boot: false });
      const frame = await c.next();
      expect(frame[2]).toBe(proto.startAction);
      c.respond(frame[1] as string, { status: 'Accepted' });
      await waitState(commandId, 'Acknowledged');
      await sleep(QUIET_MS);
      expect(c.serverCalls()).toBe(1);
      expect(await attempts(commandId)).toHaveLength(1);
      expect(jobsFor(commandId)).toHaveLength(1); // no wakeup was needed
      c.close();
    });

    it('past the TTL: the sweep loop expires the command, a later reconnect sends nothing', async () => {
      const s = await newStation();
      const commandId = await createStart(s.stationId, { ttlSeconds: 30 });
      await db.pool.query("UPDATE operation.remote_command SET expires_at = now() - interval '1 minute' WHERE id = $1", [commandId]);
      await waitState(commandId, 'Expired');
      expect(await attempts(commandId)).toEqual([]);
      const c = await connect(proto, s);
      await sleep(QUIET_MS);
      expect(c.serverCalls()).toBe(0);
      expect((await row(commandId)).state).toBe('Expired');
      expect(await attempts(commandId)).toEqual([]);
      c.close();
    });

    it('a Dispatched command whose charger never replies becomes Indeterminate through the sweep loop (stale threshold 2 s)', async () => {
      const s = await newStation();
      const c = await connect(proto, s);
      const commandId = await createStart(s.stationId);
      const frame = await c.next();
      expect(frame[2]).toBe(proto.startAction);
      await waitState(commandId, 'Dispatched');
      await waitState(commandId, 'Indeterminate'); // gateway response timeout is 30 s, so this is the sweep
      expect(c.serverCalls()).toBe(1);
      expect(await attempts(commandId)).toHaveLength(1);
      await drained();
      c.close();
    });
  });
});
