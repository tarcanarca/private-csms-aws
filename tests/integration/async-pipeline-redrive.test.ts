import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { InboundEventEnvelope } from '@csms/contracts';
import { TestCharger } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { switchableProxy } from '../support/faults.js';
import { SQS_ENDPOINT, createTestQueue, type TestQueue } from '../support/sqs.js';
import { BOOT_PAYLOAD, operator, sqsPublisher, startControl, startGateway, startProcessor } from '../support/stack.js';
// RELIABILITY: Async event for an unknown transaction; Control unavailable.
// Retry behaviour: this file uses the production maxReceiveCount (5). The DLQ routing tests in async-pipeline.test.ts use 2.
const WAIT = { timeout: 15_000, interval: 100 };
describe('Async pipeline retries with the production redrive policy', () => {
  let db: TestDatabase;
  let queue: TestQueue;
  let control: Awaited<ReturnType<typeof startControl>>;
  let proxy: Awaited<ReturnType<typeof switchableProxy>>;
  let gw: Awaited<ReturnType<typeof startGateway>>;
  let processor: ReturnType<typeof startProcessor>;
  let op: ReturnType<typeof operator>;
  let n = 0;
  beforeAll(async () => {
    db = await createTestDatabase();
    queue = await createTestQueue();
    control = await startControl(db.pool);
    proxy = await switchableProxy(control.url);
    gw = await startGateway(control.url, {}, { publisher: sqsPublisher(SQS_ENDPOINT, queue.url) });
    processor = startProcessor(SQS_ENDPOINT, queue.url, proxy.url);
    op = operator(control.url);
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
    const stationId = `ASR-${++n}`;
    const { password } = await op.createStation(stationId);
    const c = await TestCharger.connect(gw.port, stationId, password);
    await c.call('BootNotification', BOOT_PAYLOAD);
    return { stationId, c };
  }
  const one = async <T>(sql: string, params: unknown[]) => (await db.pool.query(sql, params)).rows[0] as T;
  const inboxCount = async (prefix: string) =>
    (await one<{ n: number }>('SELECT count(*)::int AS n FROM messaging.inbox WHERE idempotency_key LIKE $1', [`%:${prefix}:%`])).n;
  const dlqBodies = async () => (await queue.peekDlq()).map((b) => JSON.parse(b) as InboundEventEnvelope);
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
});
