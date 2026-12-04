/**
 * Phase 2 acceptance gate (architecture section 12):
 * one consistent session; duplicate async input causes no duplicate effects; lost sync response recovery.
 *
 * Topology: two gateway replicas, Charging Control, the Event Processor and ElasticMQ (queue + DLQ).
 * Every async message is sent twice: once through each replica, with different connections and message ids.
 * Gateway A's StartTransaction reply is lost after Control committed it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestCharger } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { delayingProxy } from '../support/faults.js';
import { SQS_ENDPOINT, createTestQueue, type TestQueue } from '../support/sqs.js';
import { BOOT_PAYLOAD, operator, sqsPublisher, startControl, startGateway, startProcessor } from '../support/stack.js';

const WAIT = { timeout: 15_000, interval: 100 };

describe('Phase 2 acceptance: authorized session', () => {
  let db: TestDatabase;
  let queue: TestQueue;
  let control: Awaited<ReturnType<typeof startControl>>;
  let slowStart: Awaited<ReturnType<typeof delayingProxy>>;
  let gwA: Awaited<ReturnType<typeof startGateway>>;
  let gwB: Awaited<ReturnType<typeof startGateway>>;
  let processor: ReturnType<typeof startProcessor>;
  let op: ReturnType<typeof operator>;

  beforeAll(async () => {
    db = await createTestDatabase();
    queue = await createTestQueue();
    control = await startControl(db.pool);
    slowStart = await delayingProxy(control.url, ['/internal/ocpp/start-transaction']);
    gwA = await startGateway(slowStart.url, { startTransactionTimeoutMs: 300 }, { publisher: sqsPublisher(SQS_ENDPOINT, queue.url) });
    gwB = await startGateway(control.url, {}, { publisher: sqsPublisher(SQS_ENDPOINT, queue.url) });
    processor = startProcessor(SQS_ENDPOINT, queue.url, control.url);
    op = operator(control.url);
  });
  afterAll(async () => {
    await processor.stop();
    await Promise.all([gwA.server.stop(), gwB.server.stop()]);
    await slowStart.close();
    await control.app.close();
    await queue.drop();
    await db.drop();
  });

  it('meets the gate end to end', async () => {
    // Provisioning through the operator API.
    const { password } = await op.createStation('ACC-1');
    const driver = (await (await op.call('POST', '/api/v1/drivers', { displayName: 'Acceptance' })).json()) as { id: string };
    expect((await op.call('POST', `/api/v1/drivers/${driver.id}/tags`, { idTag: 'ACCEPTTAG1' })).status).toBe(201);

    const a = await TestCharger.connect(gwA.port, 'ACC-1', password);
    const b = await TestCharger.connect(gwB.port, 'ACC-1', password);
    /** Send an async message through both replicas (new connection and message id each time). */
    const twice = async (action: string, payload: unknown) => {
      expect((await a.call(action, payload))[2]).toEqual({});
      expect((await b.call(action, payload))[2]).toEqual({});
    };

    expect((await a.call('BootNotification', BOOT_PAYLOAD))[2]).toMatchObject({ status: 'Accepted' });
    expect((await a.call('Authorize', { idTag: 'ACCEPTTAG1' }))[2]).toEqual({ idTagInfo: { status: 'Accepted' } });
    await twice('StatusNotification', { connectorId: 1, errorCode: 'NoError', status: 'Preparing', timestamp: '2026-12-02T10:00:00Z' });

    // Lost sync response: Control commits, the reply to replica A arrives too late.
    const start = { connectorId: 1, idTag: 'ACCEPTTAG1', meterStart: 10_000, timestamp: '2026-12-02T10:00:05Z' };
    slowStart.setDelayMs(800);
    const lost = await a.call('StartTransaction', start, 'start-1');
    expect(lost.slice(0, 3)).toEqual([4, 'start-1', 'InternalError']);
    await new Promise((r) => setTimeout(r, 900));
    slowStart.setDelayMs(0);
    // The station retries through replica B with a new message id and gets the committed transaction.
    const recovered = await b.call('StartTransaction', start, 'start-2');
    const { transactionId } = recovered[2] as { transactionId: number };
    expect(recovered[2]).toEqual({ transactionId, idTagInfo: { status: 'Accepted' } });

    await twice('StatusNotification', { connectorId: 1, errorCode: 'NoError', status: 'Charging', timestamp: '2026-12-02T10:00:06Z' });
    for (const [minute, wh] of [[10, 12_000], [20, 14_000]] as const) {
      await twice('MeterValues', {
        connectorId: 1, transactionId,
        meterValue: [{ timestamp: `2026-12-02T10:${minute}:00Z`, sampledValue: [{ value: String(wh), measurand: 'Energy.Active.Import.Register', unit: 'Wh' }] }],
      });
    }
    await twice('StopTransaction', {
      transactionId, idTag: 'ACCEPTTAG1', meterStop: 16_500, timestamp: '2026-12-02T10:30:00Z', reason: 'EVDisconnected',
      transactionData: [{ timestamp: '2026-12-02T10:30:00Z', sampledValue: [{ value: '16500', context: 'Transaction.End' }] }],
    });
    await twice('StatusNotification', { connectorId: 1, errorCode: 'NoError', status: 'Available', timestamp: '2026-12-02T10:30:01Z' });

    // Wait until the queue is fully drained.
    await vi.waitFor(async () => expect(await queue.depth()).toEqual({ visible: 0, inFlight: 0 }), WAIT);

    // One consistent session, read through the operator API.
    const list = (await (await op.call('GET', '/api/v1/sessions?stationId=ACC-1')).json()) as { items: Array<{ id: string }> };
    expect(list.items).toHaveLength(1);
    const session = (await (await op.call('GET', `/api/v1/sessions/${list.items[0]!.id}`)).json()) as Record<string, unknown>;
    expect(session).toMatchObject({
      ocppVersion: '1.6', transactionId: String(transactionId), stationId: 'ACC-1', evseId: null, connectorId: 1, idTagHint: '****TAG1', authorizationStatus: 'Accepted',
      state: 'Completed', completeness: 'Complete', meterStartWh: 10_000, meterStopWh: 16_500, energyWh: 6_500,
      stoppedAt: '2026-12-02T10:30:00.000Z', stopReason: 'EVDisconnected',
    });
    // Duplicate async input caused no duplicate effects.
    expect((session['meterReadings'] as Array<{ value: string }>).map((m) => m.value)).toEqual(['12000', '14000', '16500']);
    const outbox = await db.pool.query('SELECT event_type FROM messaging.outbox_event ORDER BY created_at');
    expect(outbox.rows.map((r) => r.event_type)).toEqual(['SessionStarted', 'SessionEnded']);
    const sessions = await db.pool.query("SELECT count(*)::int AS n FROM session.charging_session WHERE station_id = 'ACC-1'");
    expect(sessions.rows[0].n).toBe(1);
    const connectors = (await (await op.call('GET', '/api/v1/stations/ACC-1/connectors')).json()) as { items: unknown[] };
    expect(connectors.items).toEqual([expect.objectContaining({ ocppVersion: '1.6', evseId: null, connectorId: 1, status: 'Available', statusAt: '2026-12-02T10:30:01.000Z' })]);
    // Nothing was dead-lettered.
    expect(await queue.depth(queue.dlqUrl)).toEqual({ visible: 0, inFlight: 0 });
    expect(JSON.stringify(session)).not.toContain('ACCEPTTAG1');

    a.close();
    b.close();
  });
});
