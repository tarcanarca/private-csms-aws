import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { inboundIdempotencyKey, type IncidentListViewType, type IncidentView, type InboundEventEnvelope } from '@csms/contracts';
import { HttpControlClient as CoordinatorControlClient, ReconcileRunner, SummaryGauges } from '@csms/comm-recon-coordinator';
import { createPool } from '@csms/persistence';
import { SpanKind } from '@csms/observability';
import { startTestMetrics, startTestTracing } from '@csms/observability/testing';
import { createLogger } from '@csms/observability';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestCharger } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { SQS_ENDPOINT, createTestQueue, type TestQueue } from '../support/sqs.js';
import { BOOT_PAYLOAD, INTERNAL_TOKEN, OPERATOR_TOKEN, operator, sqsPublisher, startControl, startGateway, startProcessor } from '../support/stack.js';

// Phase 6 acceptance (architecture section 12, ADR 0010): "Incidents persist, traces join gateway/worker/domain, queue/DLQ issues
// are visible." One story with the real Control, Gateway, Event Processor, the Coordinator's reconcile loop and summary gauges,
// PostgreSQL and ElasticMQ, an in-memory tracer and an in-memory meter provider. The thresholds are the defaults (stale session 6 h,
// sequence gap grace 10 min); the evidence is moved into the past with SQL instead of waiting.
// Not part of this test: the AWS side (the ADOT sidecar, X-Ray, CloudWatch alarms), which needs an apply to dev.

const TAG = 'P6ACCEPTTAG001';
const WAIT = { timeout: 20_000, interval: 50 };
const BOOT_201 = { reason: 'PowerUp', chargingStation: { vendorName: 'ACME', model: 'Z2' } };
const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

describe('Phase 6 acceptance: operations (ADR 0010)', () => {
  const tracing = startTestTracing();
  const metrics = startTestMetrics();
  let db: TestDatabase;
  let queue: TestQueue;
  let control: Awaited<ReturnType<typeof startControl>>;
  let gw: Awaited<ReturnType<typeof startGateway>>;
  let processor: ReturnType<typeof startProcessor>;
  let op: ReturnType<typeof operator>;
  let reconcile: ReconcileRunner;
  const seeded: { staleSession?: string; gapStation?: string; gapTx?: string; command?: string } = {};

  beforeAll(async () => {
    db = await createTestDatabase();
    // Parity exception (rule E1, tests/support/sqs.ts): 2 receives instead of 5, because the DLQ step checks where a poison message ends up.
    queue = await createTestQueue({ maxReceiveCount: 2 });
    control = await startControl(db.pool);
    gw = await startGateway(control.url, {}, { publisher: sqsPublisher(SQS_ENDPOINT, queue.url) });
    processor = startProcessor(SQS_ENDPOINT, queue.url, control.url);
    op = operator(control.url);
    const d = (await (await op.call('POST', '/api/v1/drivers', { displayName: 'Phase 6 acceptance' })).json()) as { id: string };
    expect((await op.call('POST', `/api/v1/drivers/${d.id}/tags`, { idTag: TAG })).status).toBe(201);
    reconcile = new ReconcileRunner(new CoordinatorControlClient(control.url, INTERNAL_TOKEN, 3_000), createLogger('test', 'silent'), 100);
  });
  afterAll(async () => {
    await reconcile.stop();
    await processor.stop();
    await gw.server.stop();
    await control.app.close();
    await queue.drop();
    await db.drop();
    await metrics.stop();
    await tracing.stop();
  });

  const incidents = async (query = ''): Promise<IncidentView[]> => ((await (await op.call('GET', `/api/v1/incidents?limit=200${query}`)).json()) as IncidentListViewType).items;
  const named = (name: string) => tracing.spans().filter((s) => s.name === name);
  async function station(protocol: 'ocpp1.6' | 'ocpp2.0.1') {
    const stationId = `P6A-${randomUUID().slice(0, 8)}`;
    const { password } = await op.createStation(stationId);
    const c = await TestCharger.connect(gw.port, stationId, password, { protocols: [protocol] });
    expect((await c.call('BootNotification', protocol === 'ocpp1.6' ? BOOT_PAYLOAD : BOOT_201))[2]).toMatchObject({ status: 'Accepted' });
    return { stationId, c };
  }

  it('step 1: three things go wrong (a stale session, a missing seqNo, a command of unknown outcome) and the Coordinator loop records each as an incident', async () => {
    // A 1.6 session that has been silent for 8 hours.
    const a = await station('ocpp1.6');
    const start = await a.c.call('StartTransaction', { connectorId: 1, idTag: TAG, meterStart: 100, timestamp: new Date().toISOString() });
    expect((start[2] as { idTagInfo: { status: string } }).idTagInfo.status).toBe('Accepted');
    await db.pool.query(`UPDATE session.charging_session SET started_at = now() - interval '8 hours', updated_at = now() - interval '8 hours' WHERE station_id = $1`, [a.stationId]);
    seeded.staleSession = (await db.pool.query<{ id: string }>(`SELECT id FROM session.charging_session WHERE station_id = $1`, [a.stationId])).rows[0]!.id;

    // A 2.0.1 session whose Ended arrived with seqNo 1 missing, 20 minutes ago.
    const b = await station('ocpp2.0.1');
    const tx = `tx-acc-${randomUUID().slice(0, 6)}`;
    const base = { transactionInfo: { transactionId: tx, chargingState: 'Charging' }, evse: { id: 1, connectorId: 1 } };
    await b.c.call('TransactionEvent', { ...base, eventType: 'Started', seqNo: 0, timestamp: '2026-12-14T10:00:00Z', triggerReason: 'Authorized', idToken: { idToken: TAG, type: 'ISO14443' } });
    await b.c.call('TransactionEvent', { ...base, eventType: 'Ended', seqNo: 2, timestamp: '2026-12-14T10:05:00Z', triggerReason: 'EVCommunicationLost', transactionInfo: { transactionId: tx, stoppedReason: 'EVDisconnected' } });
    await vi.waitFor(async () => expect((await db.pool.query(`SELECT ended_seq_no FROM session.transaction_stream WHERE station_id = $1`, [b.stationId])).rows[0]).toEqual({ ended_seq_no: 2 }), WAIT);
    await vi.waitFor(async () => expect(await queue.depth()).toEqual({ visible: 0, inFlight: 0 }), WAIT);
    await db.pool.query(`UPDATE session.transaction_event SET received_at = now() - interval '20 minutes' WHERE station_id = $1 AND seq_no = 2`, [b.stationId]);
    seeded.gapStation = b.stationId;
    seeded.gapTx = tx;

    // A remote start whose outcome is unknown.
    const res = await fetch(`${control.url}/api/v1/stations/${a.stationId}/commands/remote-start`, {
      method: 'POST',
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ idTag: TAG, connectorId: 1 }),
    });
    seeded.command = ((await res.json()) as { id: string }).id;
    await db.pool.query(`UPDATE operation.remote_command SET state = 'Indeterminate' WHERE id = $1`, [seeded.command]);

    const before = await sessionState();
    tracing.reset();
    reconcile.start();
    await vi.waitFor(async () => {
      const open = await incidents('&state=Open');
      expect(open.map((i) => `${i.type}:${i.subject}`)).toEqual(
        expect.arrayContaining([`SessionStale:${seeded.staleSession}`, `SessionIncomplete:${seeded.gapStation}/${seeded.gapTx}`, `CommandIndeterminate:${seeded.command}`]),
      );
    }, WAIT);
    const all = await incidents();
    expect(all.find((i) => i.type === 'SessionStale' && i.subject === seeded.staleSession)).toMatchObject({ severity: 'warning', state: 'Open', stationId: a.stationId });
    expect(all.find((i) => i.type === 'SessionIncomplete')).toMatchObject({ severity: 'critical', state: 'Open', stationId: b.stationId, details: { endedSeqNo: 2, nextSeqNo: 1 } });
    expect(all.find((i) => i.type === 'CommandIndeterminate')).toMatchObject({ severity: 'warning', state: 'Open', stationId: a.stationId });
    // Reconciliation only detects: no session was closed or inferred, whatever it found.
    expect(await sessionState()).toEqual(before);
    a.c.close();
    b.c.close();
  });

  it('step 2: the incidents are in PostgreSQL, not in a process: a second Control instance with its own connection pool serves the same ones', async () => {
    const before = (await incidents()).map((i) => i.id).sort();
    expect(before.length).toBeGreaterThanOrEqual(3);
    const pool = createPool(db.url, 2);
    const second = await startControl(pool);
    try {
      const listed = (await (await fetch(`${second.url}/api/v1/incidents?limit=200`, { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } })).json()) as IncidentListViewType;
      expect(listed.items.map((i) => i.id).sort()).toEqual(before);
    } finally {
      await second.app.close();
      await pool.end();
    }
    const rows = await db.pool.query(`SELECT count(*)::int AS n FROM operation.incident WHERE state <> 'Resolved'`);
    expect(rows.rows[0].n).toBeGreaterThanOrEqual(3);
  });

  it('step 3: an operator acknowledges one and resolves another; the rest stay open and the Coordinator reports them as gauges', async () => {
    const open = await incidents('&state=Open');
    const stale = open.find((i) => i.type === 'SessionStale' && i.subject === seeded.staleSession)!;
    const indeterminate = open.find((i) => i.type === 'CommandIndeterminate' && i.subject === seeded.command)!;
    expect((await op.call('POST', `/api/v1/incidents/${stale.id}/acknowledge`, { actor: 'anna' })).status).toBe(200);
    expect((await op.call('POST', `/api/v1/incidents/${indeterminate.id}/resolve`, { actor: 'anna', reason: 'asked the driver, the car did not start' })).status).toBe(200);

    reconcile.start();
    await new Promise((r) => setTimeout(r, 500)); // several runs
    await reconcile.stop();
    const after = await incidents();
    expect(after.find((i) => i.id === stale.id)).toMatchObject({ state: 'Acknowledged', acknowledgedBy: 'anna' }); // still true, still acknowledged
    expect(after.filter((i) => i.type === 'CommandIndeterminate' && i.subject === seeded.command)).toHaveLength(1); // an operator's resolution is final for a command
    expect(after.find((i) => i.type === 'SessionIncomplete' && i.subject === `${seeded.gapStation}/${seeded.gapTx}`)?.state).toBe('Open');

    await metrics.reset();
    const gauges = new SummaryGauges(new CoordinatorControlClient(control.url, INTERNAL_TOKEN, 3_000), createLogger('test', 'silent'), 1_000);
    gauges.register();
    await gauges.refresh();
    const gauge = await metrics.read('csms.incidents.open');
    const value = (type: string, severity: string) => gauge.find((p) => p.labels['type'] === type && p.labels['severity'] === severity)?.value;
    expect(value('SessionStale', 'warning')).toBeGreaterThanOrEqual(1);
    expect(value('SessionIncomplete', 'critical')).toBeGreaterThanOrEqual(1);
    expect(value('CommandIndeterminate', 'warning') ?? 0).toBe(0); // resolved, so no longer open
    expect((await metrics.read('csms.sessions.incomplete'))[0]?.value).toBeGreaterThanOrEqual(1);
  });

  it('step 4: a trace joins the gateway, the queue, the worker and the domain, and the Coordinator\'s reconcile run joins Control', async () => {
    const { stationId, c } = await station('ocpp1.6');
    const start = await c.call('StartTransaction', { connectorId: 1, idTag: TAG, meterStart: 10, timestamp: new Date().toISOString() });
    const transactionId = (start[2] as { transactionId: number }).transactionId;
    tracing.reset();
    expect((await c.call('StopTransaction', { transactionId, meterStop: 50, timestamp: new Date().toISOString() }))[2]).toBeDefined();
    await vi.waitFor(() => expect(named('POST /internal/ocpp/events').filter((s) => s.kind === SpanKind.SERVER)).toHaveLength(1), WAIT);
    const root = named('ocpp.call StopTransaction')[0]!;
    const chain = ['sqs.publish inbound', 'sqs.process'].map((n) => named(n)[0]!);
    const control_ = named('POST /internal/ocpp/events').find((s) => s.kind === SpanKind.SERVER)!;
    for (const s of [...chain, control_]) expect(s.spanContext().traceId).toBe(root.spanContext().traceId);
    expect(chain[0]!.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
    expect(chain[1]!.parentSpanContext?.spanId).toBe(chain[0]!.spanContext().spanId);
    expect(root.attributes['csms.station_id']).toBe(stationId);

    tracing.reset();
    await new ReconcileRunner(new CoordinatorControlClient(control.url, INTERNAL_TOKEN, 3_000), createLogger('test', 'silent'), 1_000).runOnce();
    const client = named('POST /internal/operations/reconcile').find((s) => s.kind === SpanKind.CLIENT)!;
    const server = named('POST /internal/operations/reconcile').find((s) => s.kind === SpanKind.SERVER)!;
    expect(server.spanContext().traceId).toBe(client.spanContext().traceId);
    expect(server.parentSpanContext?.spanId).toBe(client.spanContext().spanId);
    c.close();
  });

  it('step 5: a poison message is visible: it reaches the DLQ, is counted, raises a critical incident, and the alarms for it exist', async () => {
    const { stationId, c } = await station('ocpp1.6');
    const connectionId = randomUUID();
    const envelope = (status: string): InboundEventEnvelope => ({
      schemaVersion: 1,
      idempotencyKey: inboundIdempotencyKey({ ocppVersion: '1.6', stationId, connectionId, ocppMessageId: 'poison-1', eventType: 'StatusNotification' }),
      stationId,
      ocppVersion: '1.6',
      connectionId,
      ocppMessageId: 'poison-1',
      receivedAt: new Date().toISOString(),
      eventType: 'StatusNotification',
      payload: { connectorId: 1, errorCode: 'NoError', status, timestamp: '2026-12-14T10:00:00Z' },
    } as InboundEventEnvelope);
    await metrics.reset();
    const publisher = sqsPublisher(SQS_ENDPOINT, queue.url);
    await publisher.publish(envelope('Available'));
    await vi.waitFor(async () => expect(await metrics.total('csms.inbound.outcome', { outcome: 'applied' })).toBe(1), WAIT);
    await publisher.publish(envelope('Charging')); // same key, another payload: Control answers 422 every time

    await vi.waitFor(async () => expect((await queue.depth(queue.dlqUrl)).visible).toBe(1), { timeout: 30_000, interval: 100 });
    expect(await metrics.total('csms.inbound.outcome', { outcome: 'poison' })).toBeGreaterThanOrEqual(2); // received maxReceiveCount (2) times
    expect(await metrics.total('csms.inbox.payload_conflict')).toBeGreaterThanOrEqual(2);
    const key = envelope('x').idempotencyKey;
    await vi.waitFor(async () => expect((await incidents('&type=InboxConflict')).filter((i) => i.subject === key)).toHaveLength(1), WAIT);
    expect((await incidents('&type=InboxConflict')).find((i) => i.subject === key)).toMatchObject({ severity: 'critical', state: 'Open', stationId });

    // The AWS side of "visible": a dead-letter alarm and an age alarm for each queue, and the critical-incident alarm, exist in Terraform.
    const dev = read('infrastructure/terraform/environments/dev/main.tf');
    expect(dev).toMatch(/inbound\s*=\s*{\s*name\s*=\s*module\.inbound_queue\.name,\s*dlq_name\s*=\s*module\.inbound_queue\.dlq_name/);
    expect(dev).toMatch(/command\s*=\s*{\s*name\s*=\s*module\.command_queue\.name,\s*dlq_name\s*=\s*module\.command_queue\.dlq_name/);
    const alarms = read('infrastructure/terraform/modules/observability/main.tf');
    for (const a of ['dlq_not_empty', 'queue_oldest_age', 'critical_incidents_open', 'outbox_oldest_age', 'availability']) expect(alarms).toContain(`"aws_cloudwatch_metric_alarm" "${a}"`);
    c.close();
  });

  async function sessionState(): Promise<string> {
    const [s, t, e, c, r] = await Promise.all(
      [
        'SELECT * FROM session.charging_session ORDER BY id',
        'SELECT * FROM session.transaction_stream ORDER BY station_id, transaction_id',
        'SELECT * FROM session.transaction_event ORDER BY station_id, transaction_id, seq_no',
        'SELECT id, state, row_version FROM operation.remote_command ORDER BY id',
        'SELECT id, lifecycle, enforcement, row_version FROM operation.reservation ORDER BY id',
      ].map(async (sql) => (await db.pool.query(sql)).rows),
    );
    return JSON.stringify({ s, t, e, c: c?.filter((x) => x.id !== seeded.command), r });
  }
});
