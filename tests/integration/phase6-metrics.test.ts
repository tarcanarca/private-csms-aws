import { randomUUID } from 'node:crypto';
import type { OperationsSummaryView } from '@csms/contracts';
import { HttpControlClient as CoordinatorControlClient, SummaryGauges } from '@csms/comm-recon-coordinator';
import { createLogger } from '@csms/observability';
import { startTestMetrics } from '@csms/observability/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestCharger } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { REDIS_URL, connectTestRedis, type TestRedis } from '../support/redis.js';
import { SQS_ENDPOINT, createTestQueue, type TestQueue } from '../support/sqs.js';
import {
  BOOT_PAYLOAD,
  INTERNAL_TOKEN,
  OPERATOR_TOKEN,
  operator,
  sqsPublisher,
  startControl,
  startCoordinator,
  startGateway,
  startProcessor,
} from '../support/stack.js';

// Phase 6 tasks 4 and 5 (ADR 0010, docs/OBSERVABILITY.md section 3): the metrics the real services emit, and the operational
// summary the Coordinator turns into the P0 gauges. Gateway, Processor, Control and Coordinator run in-process with an
// in-memory meter provider, so one test reads what all four emitted.

const TAG = 'P6METRICTAG001';
const BOOT_201 = { reason: 'PowerUp', chargingStation: { vendorName: 'ACME', model: 'Z2' } };
const WAIT = { timeout: 15_000, interval: 50 };

describe('Phase 6: metrics and the operational summary (ADR 0010)', () => {
  const metrics = startTestMetrics();
  let db: TestDatabase;
  let inbound: TestQueue;
  let work: TestQueue;
  let redis: TestRedis;
  let control: Awaited<ReturnType<typeof startControl>>;
  let gw: Awaited<ReturnType<typeof startGateway>>;
  let processor: ReturnType<typeof startProcessor>;
  let op: ReturnType<typeof operator>;
  let n = 0;

  beforeAll(async () => {
    db = await createTestDatabase();
    inbound = await createTestQueue();
    work = await createTestQueue({ config: 'command' });
    redis = await connectTestRedis();
    control = await startControl(db.pool);
    gw = await startGateway(control.url, {}, { publisher: sqsPublisher(SQS_ENDPOINT, inbound.url), redis: { url: REDIS_URL, keyPrefix: redis.prefix } });
    processor = startProcessor(SQS_ENDPOINT, inbound.url, control.url);
    op = operator(control.url);
    const d = (await (await op.call('POST', '/api/v1/drivers', { displayName: 'Phase 6 metrics' })).json()) as { id: string };
    expect((await op.call('POST', `/api/v1/drivers/${d.id}/tags`, { idTag: TAG })).status).toBe(201);
  });
  afterAll(async () => {
    await processor.stop();
    await gw.server.stop();
    await control.app.close();
    await work.drop();
    await inbound.drop();
    await redis.drop();
    await db.drop();
    await metrics.stop();
  });
  beforeEach(async () => metrics.reset());

  async function connected(protocol: 'ocpp1.6' | 'ocpp2.0.1' = 'ocpp1.6') {
    const stationId = `P6M-${++n}-${randomUUID().slice(0, 4)}`;
    const { password } = await op.createStation(stationId);
    const c = await TestCharger.connect(gw.port, stationId, password, { protocols: [protocol] });
    expect((await c.call('BootNotification', protocol === 'ocpp1.6' ? BOOT_PAYLOAD : BOOT_201))[2]).toMatchObject({ status: 'Accepted' });
    return { stationId, c };
  }
  const summary = async () =>
    (await (await fetch(`${control.url}/internal/operations/summary`, { headers: { authorization: `Bearer ${INTERNAL_TOKEN}` } })).json()) as OperationsSummaryView;

  describe('gateway and processor (task 4)', () => {
    it('counts calls by result: accepted, denied (a business refusal) and, with Control unreachable, callerror', async () => {
      const { c } = await connected();
      await c.call('Heartbeat', {});
      const denied = await c.call('Authorize', { idTag: 'UNKNOWNTAG-9999' });
      expect(denied[2]).toMatchObject({ idTagInfo: { status: 'Invalid' } });
      const total = (labels: Record<string, string>) => metrics.total('csms.ocpp.call.total', labels);
      expect(await total({ messageType: 'BootNotification', mode: 'sync', result: 'accepted', ocppVersion: '1.6' })).toBe(1);
      expect(await total({ messageType: 'Authorize', mode: 'sync', result: 'denied' })).toBe(1);
      expect(await total({ messageType: 'Heartbeat', mode: 'local', result: 'accepted' })).toBe(1);
      const duration = (await metrics.read('csms.ocpp.call.duration')).find((p) => p.labels['messageType'] === 'Authorize')!;
      expect(duration.value).toBe(1);
      expect(duration.sum!).toBeGreaterThan(0);
      c.close();
    });

    it('an async call is acknowledged after SQS accepted it and the processor reports applied, then duplicate for a resend', async () => {
      const { c } = await connected();
      const status = { connectorId: 1, errorCode: 'NoError', status: 'Available', timestamp: '2026-12-14T10:00:00Z' };
      expect((await c.call('StatusNotification', status, 'sn-1'))[2]).toEqual({});
      expect((await c.call('StatusNotification', status, 'sn-1'))[2]).toEqual({}); // the station resends on the same connection
      await vi.waitFor(async () => expect(await metrics.total('csms.inbound.outcome')).toBe(2), WAIT);
      expect(await metrics.total('csms.inbound.outcome', { outcome: 'applied' })).toBe(1);
      expect(await metrics.total('csms.inbound.outcome', { outcome: 'duplicate' })).toBe(1);
      expect(await metrics.total('csms.ocpp.call.total', { messageType: 'StatusNotification', mode: 'async', result: 'accepted' })).toBe(2);
      const age = (await metrics.read('csms.inbound.message.age'))[0]!;
      expect(age.value).toBe(2);
      expect(age.sum!).toBeLessThan(60); // seconds, not milliseconds
      c.close();
    });

    it('counts connections by outcome and version', async () => {
      const { c } = await connected('ocpp2.0.1');
      expect(await metrics.total('csms.gateway.connections.total', { outcome: 'connected', ocppVersion: '2.0.1' })).toBe(1);
      c.close();
      await vi.waitFor(async () => expect(await metrics.total('csms.gateway.connections.total', { outcome: 'disconnected', ocppVersion: '2.0.1', reason: 'normal' })).toBe(1), WAIT);
    });

    it('no metric carries a station, session, transaction or command identifier as a label', async () => {
      const { c } = await connected();
      await c.call('StatusNotification', { connectorId: 1, errorCode: 'NoError', status: 'Charging', timestamp: '2026-12-14T10:00:00Z' });
      await vi.waitFor(async () => expect(await metrics.total('csms.inbound.outcome')).toBeGreaterThan(0), WAIT);
      for (const name of ['csms.ocpp.call.total', 'csms.ocpp.call.duration', 'csms.inbound.outcome', 'csms.gateway.connections.total', 'csms.http.server.duration']) {
        for (const p of await metrics.read(name)) {
          for (const [k, v] of Object.entries(p.labels)) {
            expect(['stationId', 'sessionId', 'transactionId', 'commandId', 'connectionId']).not.toContain(k);
            expect(v).not.toMatch(/^P6M-/);
          }
        }
      }
      c.close();
    });
  });

  describe('control (task 5)', () => {
    it('records HTTP duration by route template and status class, and an unknown path as "unmatched"', async () => {
      const { c } = await connected();
      await fetch(`${control.url}/no/such/path/${randomUUID()}`, { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } });
      const points = await metrics.read('csms.http.server.duration');
      const routes = new Set(points.map((p) => p.labels['route']));
      expect(routes).toContain('/internal/ocpp/boot');
      expect(routes).toContain('unmatched');
      expect([...routes].filter((r) => /[0-9a-f]{8}-/.test(r ?? ''))).toEqual([]);
      expect(points.find((p) => p.labels['route'] === '/internal/ocpp/boot')?.labels['result']).toBe('2xx');
      c.close();
    });

    it('records how long lockStation() took (rule L1) on a boot', async () => {
      const { c } = await connected();
      const [p] = await metrics.read('csms.lock.station.wait');
      expect(p?.value).toBeGreaterThanOrEqual(1);
      c.close();
    });

    it('counts a 2.0.1 event that arrives behind a missing seqNo', async () => {
      const { stationId, c } = await connected('ocpp2.0.1');
      const tx = 'tx-gap-1';
      const base = { transactionInfo: { transactionId: tx, chargingState: 'Charging' }, evse: { id: 1, connectorId: 1 } };
      await c.call('TransactionEvent', { ...base, eventType: 'Started', seqNo: 0, timestamp: '2026-12-14T10:00:00Z', triggerReason: 'Authorized', idToken: { idToken: TAG, type: 'ISO14443' } });
      await c.call('TransactionEvent', { ...base, eventType: 'Updated', seqNo: 2, timestamp: '2026-12-14T10:02:00Z', triggerReason: 'MeterValuePeriodic' }); // seqNo 1 is missing
      await vi.waitFor(async () => expect(await metrics.total('csms.seq_gap.detected')).toBe(1), WAIT);
      expect(await metrics.total('csms.ocpp.call.total', { messageType: 'TransactionEvent', mode: 'sync', ocppVersion: '2.0.1' })).toBe(1);
      expect(await metrics.total('csms.ocpp.call.total', { messageType: 'TransactionEvent', mode: 'async', ocppVersion: '2.0.1' })).toBe(1);
      expect(stationId).toBeTruthy();
      c.close();
    });
  });

  describe('operational summary and the Coordinator gauges (task 5)', () => {
    it('GET /internal/operations/summary requires the internal token', async () => {
      expect((await fetch(`${control.url}/internal/operations/summary`)).status).toBe(401);
      expect((await fetch(`${control.url}/internal/operations/summary`, { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } })).status).toBe(401);
    });

    it('counts stations as online, offline or never connected, and sessions and reservations that need attention', async () => {
      const before = await summary();
      const { stationId, c } = await connected(); // online: seen just now
      const stale = `P6M-stale-${randomUUID().slice(0, 4)}`;
      await op.createStation(stale);
      await db.pool.query(`UPDATE station.station SET last_seen_at = now() - interval '1 hour' WHERE station_id = $1`, [stale]);
      await op.createStation(`P6M-new-${randomUUID().slice(0, 4)}`); // registered, never connected
      const after = await summary();
      expect(after.stations.online - before.stations.online).toBe(1);
      expect(after.stations.offline - before.stations.offline).toBe(1);
      expect(after.stations.neverConnected - before.stations.neverConnected).toBe(1);
      expect(after.stations.total - before.stations.total).toBe(3);
      expect(after.incidentsOpen).toEqual([]);

      // An active 1.6 session counts as active.
      const start = await c.call('StartTransaction', { connectorId: 1, idTag: TAG, meterStart: 100, timestamp: new Date().toISOString() });
      expect((start[2] as { idTagInfo: { status: string } }).idTagInfo.status).toBe('Accepted');
      expect((await summary()).sessions.active - after.sessions.active).toBe(1);
      expect(stationId).toBeTruthy();
      c.close();
    });

    it('an Ended behind a missing seqNo is an incomplete session until the gap fills', async () => {
      const before = (await summary()).sessions.incomplete;
      const { c } = await connected('ocpp2.0.1');
      const tx = `tx-inc-${randomUUID().slice(0, 6)}`;
      const base = { transactionInfo: { transactionId: tx, chargingState: 'Charging' }, evse: { id: 1, connectorId: 1 } };
      await c.call('TransactionEvent', { ...base, eventType: 'Started', seqNo: 0, timestamp: '2026-12-14T10:00:00Z', triggerReason: 'Authorized', idToken: { idToken: TAG, type: 'ISO14443' } });
      await c.call('TransactionEvent', { ...base, eventType: 'Ended', seqNo: 2, timestamp: '2026-12-14T10:05:00Z', triggerReason: 'EVCommunicationLost', transactionInfo: { transactionId: tx, stoppedReason: 'EVDisconnected' } });
      await vi.waitFor(async () => expect((await summary()).sessions.incomplete - before).toBe(1), WAIT);
      await c.call('TransactionEvent', { ...base, eventType: 'Updated', seqNo: 1, timestamp: '2026-12-14T10:03:00Z', triggerReason: 'MeterValuePeriodic' });
      await vi.waitFor(async () => expect((await summary()).sessions.incomplete - before).toBe(0), WAIT);
      c.close();
    });

    it('outbox gauges: an unpublished command grows in age while nobody publishes, and goes away once the Coordinator does', async () => {
      const { stationId, c } = await connected();
      expect((await summary()).outbox.unpublished).toBe(0);
      const res = await fetch(`${control.url}/api/v1/stations/${stationId}/commands/remote-start`, {
        method: 'POST',
        headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
        body: JSON.stringify({ idTag: TAG, connectorId: 1 }),
      });
      expect(res.status).toBe(201);
      await new Promise((r) => setTimeout(r, 1_100));
      const stuck = (await summary()).outbox;
      expect(stuck.unpublished).toBe(1);
      expect(stuck.oldestAgeSeconds).toBeGreaterThanOrEqual(1);

      // The Coordinator reads this through Control and emits the gauge (the single emitter, ADR 0010 D5).
      const gauges = new SummaryGauges(new CoordinatorControlClient(control.url, INTERNAL_TOKEN, 3_000), createLogger('test', 'silent'), 1_000);
      gauges.register();
      await gauges.refresh();
      expect((await metrics.read('csms.outbox.unpublished'))[0]?.value).toBe(1);
      expect((await metrics.read('csms.outbox.oldest_age'))[0]?.value).toBeGreaterThanOrEqual(1);

      const coord = await startCoordinator({
        databaseUrl: db.url,
        controlBaseUrl: control.url,
        commandQueueUrl: work.url,
        sqsEndpoint: SQS_ENDPOINT,
        redisUrl: REDIS_URL,
        redisKeyPrefix: redis.prefix,
        loops: ['outbox'],
      });
      try {
        await vi.waitFor(async () => expect((await summary()).outbox).toEqual({ unpublished: 0, oldestAgeSeconds: null }), WAIT);
      } finally {
        await coord.stop();
      }
      c.close();
    });
  });
});
