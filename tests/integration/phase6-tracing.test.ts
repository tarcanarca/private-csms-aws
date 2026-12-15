import { randomUUID } from 'node:crypto';
import { SpanKind, tracedFetch, withSpan } from '@csms/observability';
import { startTestTracing } from '@csms/observability/testing';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestCharger } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { REDIS_URL, connectTestRedis, type TestRedis } from '../support/redis.js';
import { SQS_ENDPOINT, createTestQueue, type TestQueue } from '../support/sqs.js';
import { BOOT_PAYLOAD, OPERATOR_TOKEN, operator, sqsPublisher, startControl, startCoordinator, startGateway, startProcessor, type StartedCoordinator } from '../support/stack.js';

// Phase 6 task 3 (ADR 0010): one trace joins the gateway, the queues, the Coordinator and Control. The real services run
// in-process with an in-memory tracer, so the test reads the finished spans and checks which trace and parent each has.
// Chargers send no trace context, so a trace that starts at a CALL has the gateway's `ocpp.call` span as its root.

const TAG = 'P6TRACETAG0001';
const WAIT = { timeout: 15_000, interval: 50 };

describe('Phase 6: trace propagation (ADR 0010)', () => {
  const tracing = startTestTracing();
  let db: TestDatabase;
  let inbound: TestQueue;
  let work: TestQueue;
  let redis: TestRedis;
  let control: Awaited<ReturnType<typeof startControl>>;
  let processor: ReturnType<typeof startProcessor>;
  let gw: Awaited<ReturnType<typeof startGateway>>;
  let coord: StartedCoordinator;
  let op: ReturnType<typeof operator>;
  const gatewayInstanceId = `p6t-${randomUUID().slice(0, 8)}`;
  let n = 0;

  beforeAll(async () => {
    db = await createTestDatabase();
    inbound = await createTestQueue();
    work = await createTestQueue({ config: 'command' });
    redis = await connectTestRedis();
    control = await startControl(db.pool);
    gw = await startGateway(
      control.url,
      { gatewayInstanceId, leaseRenewMs: 100, leaseTtlMs: 5_000 },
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
    const d = (await (await op.call('POST', '/api/v1/drivers', { displayName: 'Phase 6 tracing' })).json()) as { id: string };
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
    await tracing.stop();
  });

  // Spans of the setup (station creation, boot) must not be mistaken for the flow under test.
  beforeEach(() => tracing.reset());

  const named = (name: string): ReadableSpan[] => tracing.spans().filter((s) => s.name === name);
  const spanId = (s: ReadableSpan) => s.spanContext().spanId;
  const traceId = (s: ReadableSpan) => s.spanContext().traceId;
  const parentId = (s: ReadableSpan) => s.parentSpanContext?.spanId;
  const one = (name: string, trace?: string): ReadableSpan => {
    const found = named(name).filter((s) => !trace || traceId(s) === trace);
    expect(found, `span "${name}"`).toHaveLength(1);
    return found[0]!;
  };

  async function newStation() {
    const stationId = `P6T-${++n}-${randomUUID().slice(0, 4)}`;
    const { password } = await op.createStation(stationId);
    return { stationId, password };
  }

  it('StopTransaction: gateway root, SQS publish, SQS process and the Control call are one trace with the right parents', async () => {
    const s = await newStation();
    const c = await TestCharger.connect(gw.port, s.stationId, s.password);
    await c.call('BootNotification', BOOT_PAYLOAD);
    const start = await c.call('StartTransaction', { connectorId: 1, idTag: TAG, meterStart: 1000, timestamp: new Date().toISOString() });
    const transactionId = (start[2] as { transactionId: number }).transactionId;
    tracing.reset();

    const reply = await c.call('StopTransaction', { transactionId, meterStop: 1500, timestamp: new Date().toISOString() });
    expect(reply[2]).toBeDefined();
    await vi.waitFor(async () => expect(named('POST /internal/ocpp/events').filter((x) => x.kind === SpanKind.SERVER)).toHaveLength(1), WAIT);
    await vi.waitFor(async () => expect(await inbound.depth()).toEqual({ visible: 0, inFlight: 0 }), WAIT);

    const root = one('ocpp.call StopTransaction');
    expect(root.parentSpanContext).toBeUndefined();
    expect(root.kind).toBe(SpanKind.SERVER);
    expect(root.attributes).toMatchObject({ 'ocpp.message_type': 'StopTransaction', 'ocpp.version': '1.6', 'csms.station_id': s.stationId, 'ocpp.reply': 'callresult' });

    const publish = one('sqs.publish inbound');
    const process = one('sqs.process');
    const client = named('POST /internal/ocpp/events').find((x) => x.kind === SpanKind.CLIENT)!;
    const server = named('POST /internal/ocpp/events').find((x) => x.kind === SpanKind.SERVER)!;
    expect(parentId(publish)).toBe(spanId(root));
    expect(parentId(process)).toBe(spanId(publish));
    expect(parentId(client)).toBe(spanId(process));
    expect(parentId(server)).toBe(spanId(client));
    for (const x of [publish, process, client, server]) expect(traceId(x)).toBe(traceId(root));
    expect(process.attributes['csms.handle_result']).toBe('ack');
    c.close();
  });

  it('RemoteStart: the operator request, the outbox publish, the job, the wakeup, the claim and the send are one trace', async () => {
    const s = await newStation();
    const c = await TestCharger.connect(gw.port, s.stationId, s.password);
    expect((await c.call('BootNotification', BOOT_PAYLOAD))[2]).toMatchObject({ status: 'Accepted' });
    await vi.waitFor(async () => expect(await redis.client.hget(`${redis.prefix}csms:lease:{${s.stationId}}`, 'gatewayInstanceId')).toBe(gatewayInstanceId), WAIT);
    tracing.reset();

    // The caller (here: this test, standing in for an operator client) starts the trace and sends its context.
    let callerTrace = '';
    let commandId = '';
    await withSpan('operator client', { kind: SpanKind.CLIENT }, async (span) => {
      callerTrace = traceId(span as unknown as ReadableSpan);
      const res = await tracedFetch('POST /api/v1/stations/:id/commands/remote-start', `${control.url}/api/v1/stations/${s.stationId}/commands/remote-start`, {
        method: 'POST',
        headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
        body: JSON.stringify({ idTag: TAG, connectorId: 1 }),
      });
      expect(res.status).toBe(201);
      commandId = ((await res.json()) as { id: string }).id;
    });
    expect(callerTrace).toMatch(/^[0-9a-f]{32}$/);

    const frame = await c.next();
    expect(frame[2]).toBe('RemoteStartTransaction');
    c.respond(frame[1] as string, { status: 'Accepted' });
    await vi.waitFor(async () => {
      const r = await db.pool.query('SELECT state FROM operation.remote_command WHERE id = $1', [commandId]);
      expect(r.rows[0]).toEqual({ state: 'Acknowledged' });
    }, WAIT);
    // The outcome is published to the inbound queue and applied; wait for its Control call so that no span is still open.
    await vi.waitFor(async () => expect(named('POST /internal/ocpp/events').filter((x) => x.kind === SpanKind.SERVER)).toHaveLength(1), WAIT);

    const trace = callerTrace;
    const requestSpan = named('POST /api/v1/stations/:stationId/commands/remote-start').find((x) => x.kind === SpanKind.SERVER)!;
    expect(requestSpan, 'Control server span named after the route template').toBeDefined();
    expect(traceId(requestSpan)).toBe(trace);

    // The outbox row carries the request's context, and the Coordinator's publish span continues it.
    const stored = (await db.pool.query('SELECT traceparent FROM messaging.outbox_event WHERE aggregate_id = $1', [commandId])).rows[0] as { traceparent: string | null };
    expect(stored.traceparent).toMatch(new RegExp(`^00-${trace}-[0-9a-f]{16}-0[01]$`));
    const outboxPublish = one('outbox.publish CommandRequested', trace);
    expect(parentId(outboxPublish)).toBe(stored.traceparent!.split('-')[2]);
    expect(outboxPublish.attributes['csms.published']).toBe(true);

    const job = named('sqs.process').find((x) => parentId(x) === spanId(outboxPublish))!;
    expect(job, 'the command-work job continues the publish span').toBeDefined();
    const wakeupPublish = one('command.wakeup publish', trace);
    expect(wakeupPublish.parentSpanContext?.traceId).toBe(trace);
    const wakeup = one('command.wakeup', trace);
    expect(parentId(wakeup)).toBe(spanId(wakeupPublish));
    const deliver = one('command.deliver', trace);
    expect(parentId(deliver)).toBe(spanId(wakeup));
    const claimClient = named('POST /internal/commands/:id/claim').find((x) => x.kind === SpanKind.CLIENT)!;
    const claimServer = named('POST /internal/commands/:id/claim').find((x) => x.kind === SpanKind.SERVER)!;
    expect(parentId(claimClient)).toBe(spanId(deliver));
    expect(parentId(claimServer)).toBe(spanId(claimClient));
    const send = one('command.send', trace);
    expect(parentId(send)).toBe(spanId(deliver));
    // The outcome the gateway publishes afterwards stays in the same trace.
    expect(traceId(one('sqs.publish inbound', trace))).toBe(trace);
    c.close();
  });

  it('a request with a malformed traceparent is served and starts a new trace', async () => {
    tracing.reset();
    const res = await fetch(`${control.url}/api/v1/stations`, {
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, traceparent: 'not-a-traceparent', 'x-correlation-id': 'bad id with spaces\n' },
    });
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(named('GET /api/v1/stations')).toHaveLength(1), WAIT);
    expect(named('GET /api/v1/stations')[0]?.parentSpanContext).toBeUndefined();
  });

  it('health checks are not traced', async () => {
    tracing.reset();
    expect((await fetch(`${control.url}/healthz`)).status).toBe(200);
    // Other spans may still be finishing from the previous test (queue polling, outcome publishing), so look for this path only.
    expect(tracing.spans().filter((s) => s.attributes['url.path'] === '/healthz')).toHaveLength(0);
  });
});
