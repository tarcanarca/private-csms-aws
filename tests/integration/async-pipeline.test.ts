import { randomUUID } from 'node:crypto';
import { inboundIdempotencyKey, type InboundEventEnvelope } from '@csms/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestCharger } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { switchableProxy } from '../support/faults.js';
import { SQS_ENDPOINT, createTestQueue, type TestQueue } from '../support/sqs.js';
import { BOOT_PAYLOAD, operator, sqsPublisher, startControl, startGateway, startProcessor } from '../support/stack.js';

const WAIT = { timeout: 15_000, interval: 100 };

describe('Async pipeline: gateway -> SQS -> event processor -> Control', () => {
  let db: TestDatabase;
  let queue: TestQueue;
  let control: Awaited<ReturnType<typeof startControl>>;
  let proxy: Awaited<ReturnType<typeof switchableProxy>>;
  let gw: Awaited<ReturnType<typeof startGateway>>;
  let processor: ReturnType<typeof startProcessor>;
  let op: ReturnType<typeof operator>;
  const publisher = () => sqsPublisher(SQS_ENDPOINT, queue.url);
  let n = 0;
  const TAG = 'ASYNCTAG01';

  beforeAll(async () => {
    db = await createTestDatabase();
    queue = await createTestQueue({ maxReceiveCount: 3, visibilityTimeoutSeconds: 2 });
    control = await startControl(db.pool);
    proxy = await switchableProxy(control.url);
    gw = await startGateway(control.url, {}, { publisher: publisher() });
    processor = startProcessor(SQS_ENDPOINT, queue.url, proxy.url);
    op = operator(control.url);
    const d = (await (await op.call('POST', '/api/v1/drivers', { displayName: 'Async' })).json()) as { id: string };
    await op.call('POST', `/api/v1/drivers/${d.id}/tags`, { idTag: TAG });
  });
  afterAll(async () => {
    await processor.stop();
    await gw.server.stop();
    await proxy.close();
    await control.app.close();
    await queue.drop();
    await db.drop();
  });

  async function connect() {
    const stationId = `AS-${++n}`;
    const { password } = await op.createStation(stationId);
    const c = await TestCharger.connect(gw.port, stationId, password);
    await c.call('BootNotification', BOOT_PAYLOAD);
    return { stationId, c };
  }
  async function startTx(c: TestCharger, connectorId = 1, meterStart = 1000) {
    const r = await c.call('StartTransaction', { connectorId, idTag: TAG, meterStart, timestamp: new Date().toISOString() });
    return (r[2] as { transactionId: number }).transactionId;
  }
  const one = async <T>(sql: string, params: unknown[]) => (await db.pool.query(sql, params)).rows[0] as T;
  const inboxCount = async (prefix: string) =>
    (await one<{ n: number }>('SELECT count(*)::int AS n FROM messaging.inbox WHERE idempotency_key LIKE $1', [`%:${prefix}:%`])).n;
  const dlqBodies = async () => (await queue.peekDlq()).map((b) => JSON.parse(b) as InboundEventEnvelope);

  /** Build an envelope by hand, to inject SQS-level duplicates and conflicts the gateway would never produce. */
  function envelope<T extends InboundEventEnvelope['eventType']>(
    stationId: string,
    eventType: T,
    payload: Extract<InboundEventEnvelope, { eventType: T }>['payload'],
    ids: { connectionId?: string; ocppMessageId?: string } = {},
  ): InboundEventEnvelope {
    const connectionId = ids.connectionId ?? randomUUID();
    const ocppMessageId = ids.ocppMessageId ?? randomUUID().slice(0, 8);
    return {
      schemaVersion: 1,
      idempotencyKey: inboundIdempotencyKey({ ocppVersion: '1.6', stationId, connectionId, ocppMessageId, eventType }),
      stationId, ocppVersion: '1.6', connectionId, ocppMessageId, receivedAt: new Date().toISOString(),
      eventType, payload,
    } as InboundEventEnvelope;
  }

  it('StatusNotification is acknowledged after enqueue and applied once despite duplicate delivery', async () => {
    const { stationId, c } = await connect();
    const p = { connectorId: 1, errorCode: 'NoError', status: 'Available', timestamp: '2026-12-02T10:00:00Z' };
    expect((await c.call('StatusNotification', p, 'sn-1'))[2]).toEqual({});
    // The same CALL resent by the station on the same connection has the same idempotency key.
    expect((await c.call('StatusNotification', p, 'sn-1'))[2]).toEqual({});
    await vi.waitFor(async () => {
      expect(await one('SELECT status FROM station.connector WHERE station_id = $1 AND connector_id = 1', [stationId])).toEqual({ status: 'Available' });
      expect(await inboxCount(stationId)).toBe(1);
      expect(await queue.depth()).toEqual({ visible: 0, inFlight: 0 });
    }, WAIT);
    c.close();
  });

  it('an out-of-order StatusNotification is not applied', async () => {
    const { stationId, c } = await connect();
    await c.call('StatusNotification', { connectorId: 2, errorCode: 'NoError', status: 'Charging', timestamp: '2026-12-02T10:05:00Z' });
    await vi.waitFor(async () => expect(await inboxCount(stationId)).toBe(1), WAIT);
    await c.call('StatusNotification', { connectorId: 2, errorCode: 'NoError', status: 'Available', timestamp: '2026-12-02T10:01:00Z' });
    await vi.waitFor(async () => expect(await inboxCount(stationId)).toBe(2), WAIT);
    expect(await one('SELECT status FROM station.connector WHERE station_id = $1 AND connector_id = 2', [stationId])).toEqual({ status: 'Charging' });
    const outcomes = await db.pool.query("SELECT outcome FROM messaging.inbox WHERE idempotency_key LIKE $1 ORDER BY processed_at", [`%:${stationId}:%`]);
    expect(outcomes.rows.map((r) => r.outcome)).toEqual(['applied', 'stale']);
    c.close();
  });

  it('Control down, then up: the event is retried with backoff and processed', async () => {
    const { stationId, c } = await connect();
    proxy.setDown(true);
    const before = proxy.hits();
    try {
      await c.call('StatusNotification', { connectorId: 3, errorCode: 'NoError', status: 'Unavailable' });
      await vi.waitFor(() => expect(proxy.hits() - before).toBeGreaterThanOrEqual(1), WAIT);
      expect(await inboxCount(stationId)).toBe(0);
    } finally {
      proxy.setDown(false);
    }
    await vi.waitFor(async () => expect(await inboxCount(stationId)).toBe(1), WAIT);
    expect(await one('SELECT status FROM station.connector WHERE station_id = $1 AND connector_id = 3', [stationId])).toEqual({ status: 'Unavailable' });
    c.close();
  });

  it('the same idempotency key with a conflicting payload goes to the DLQ and changes nothing', async () => {
    const { stationId, c } = await connect();
    const ids = { connectionId: randomUUID(), ocppMessageId: 'dup-key' };
    await publisher().publish(envelope(stationId, 'StatusNotification', { connectorId: 4, errorCode: 'NoError', status: 'Available', timestamp: '2026-12-02T10:00:00Z' }, ids));
    await vi.waitFor(async () => expect(await inboxCount(stationId)).toBe(1), WAIT);
    await publisher().publish(envelope(stationId, 'StatusNotification', { connectorId: 4, errorCode: 'NoError', status: 'Faulted', timestamp: '2026-12-02T11:00:00Z' }, ids));
    await vi.waitFor(async () => {
      const dlq = await dlqBodies();
      expect(dlq.some((e) => e.stationId === stationId && e.ocppMessageId === 'dup-key')).toBe(true);
    }, WAIT);
    expect(await one('SELECT status FROM station.connector WHERE station_id = $1 AND connector_id = 4', [stationId])).toEqual({ status: 'Available' });
    c.close();
  });

  it('MeterValues delivered twice, and the same readings resent with a new message id, are stored once', async () => {
    const { stationId, c } = await connect();
    const tx = await startTx(c, 1, 1000);
    const mv = {
      connectorId: 1, transactionId: tx,
      meterValue: [{ timestamp: '2026-12-02T10:10:00Z', sampledValue: [{ value: '1500', measurand: 'Energy.Active.Import.Register', unit: 'Wh' }, { value: '7.2', measurand: 'Power.Active.Import', unit: 'kW' }] }],
    };
    const env = envelope(stationId, 'MeterValues', mv);
    await publisher().publish(env);
    await publisher().publish(env); // SQS-level duplicate
    expect((await c.call('MeterValues', mv))[2]).toEqual({}); // station resend, new message id
    await vi.waitFor(async () => {
      expect(await inboxCount(stationId)).toBe(2);
      expect(await queue.depth()).toEqual({ visible: 0, inFlight: 0 });
    }, WAIT);
    const { rows } = await db.pool.query(
      'SELECT measurand, value FROM session.meter_value m JOIN session.charging_session s ON s.id = m.session_id WHERE s.transaction_id = $1 ORDER BY measurand',
      [tx],
    );
    expect(rows).toEqual([{ measurand: 'Energy.Active.Import.Register', value: '1500' }, { measurand: 'Power.Active.Import', value: '7.2' }]);
    c.close();
  });

  it('StopTransaction twice (new message id) completes the session once with one SessionEnded row; late meter values are kept', async () => {
    const { c } = await connect();
    const tx = await startTx(c, 1, 1000);
    const stop = { transactionId: tx, meterStop: 4200, timestamp: '2026-12-02T11:00:00Z', reason: 'Local', idTag: TAG };
    expect((await c.call('StopTransaction', stop))[2]).toEqual({});
    expect((await c.call('StopTransaction', stop))[2]).toEqual({});
    const late = { connectorId: 1, transactionId: tx, meterValue: [{ timestamp: '2026-12-02T10:59:00Z', sampledValue: [{ value: '4100' }] }] };
    await c.call('MeterValues', late);
    const session = async () =>
      one<{ id: string; state: string; meter_stop_wh: string; row_version: number }>(
        'SELECT id, state, meter_stop_wh, row_version FROM session.charging_session WHERE transaction_id = $1',
        [tx],
      );
    await vi.waitFor(async () => {
      expect(await session()).toMatchObject({ state: 'Completed', meter_stop_wh: '4200', row_version: 2 });
      const mv = await one<{ n: number }>('SELECT count(*)::int AS n FROM session.meter_value WHERE session_id = $1', [(await session()).id]);
      expect(mv.n).toBe(1);
      expect(await queue.depth()).toEqual({ visible: 0, inFlight: 0 });
    }, WAIT);
    const ended = await one<{ n: number }>(
      "SELECT count(*)::int AS n FROM messaging.outbox_event WHERE aggregate_id = $1 AND event_type = 'SessionEnded'",
      [(await session()).id],
    );
    expect(ended.n).toBe(1);
    c.close();
  });

  it('a conflicting StopTransaction for a completed session goes to the DLQ', async () => {
    const { c } = await connect();
    const tx = await startTx(c, 1, 1000);
    await c.call('StopTransaction', { transactionId: tx, meterStop: 3000, timestamp: '2026-12-02T12:00:00Z' });
    await vi.waitFor(async () => expect(await one('SELECT state FROM session.charging_session WHERE transaction_id = $1', [tx])).toEqual({ state: 'Completed' }), WAIT);
    await c.call('StopTransaction', { transactionId: tx, meterStop: 9999, timestamp: '2026-12-02T12:30:00Z' });
    await vi.waitFor(async () => {
      const dlq = await dlqBodies();
      expect(dlq.some((e) => e.eventType === 'StopTransaction' && e.payload.transactionId === tx)).toBe(true);
    }, WAIT);
    expect(await one('SELECT meter_stop_wh FROM session.charging_session WHERE transaction_id = $1', [tx])).toEqual({ meter_stop_wh: '3000' });
    c.close();
  });

  it('an event for an unknown transaction is retried, then dead-lettered after maxReceiveCount (ADR 0006 F2)', async () => {
    const { stationId, c } = await connect();
    expect((await c.call('StopTransaction', { transactionId: 987654, meterStop: 1, timestamp: '2026-12-02T12:00:00Z' }))[2]).toEqual({});
    await vi.waitFor(async () => {
      const dlq = await dlqBodies();
      expect(dlq.some((e) => e.stationId === stationId && e.eventType === 'StopTransaction')).toBe(true);
    }, { timeout: 20_000, interval: 200 });
    expect(await inboxCount(stationId)).toBe(0); // nothing was recorded; a redrive after the Start lands would apply it
    c.close();
  });

  it('the gateway answers InternalError when the queue is unreachable', async () => {
    const stationId = `AS-${++n}`;
    const { password } = await op.createStation(stationId);
    const broken = await startGateway(control.url, {}, { publisher: sqsPublisher('http://127.0.0.1:1', queue.url) });
    const c = await TestCharger.connect(broken.port, stationId, password);
    const r = await c.call('StatusNotification', { connectorId: 1, errorCode: 'NoError', status: 'Available' }, 'q1');
    expect(r.slice(0, 3)).toEqual([4, 'q1', 'InternalError']);
    c.close();
    await broken.server.stop();
  });
});
