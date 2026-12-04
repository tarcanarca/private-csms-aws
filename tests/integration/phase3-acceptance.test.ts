import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestCharger } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { delayingProxy } from '../support/faults.js';
import { SQS_ENDPOINT, createTestQueue, type TestQueue } from '../support/sqs.js';
import { BOOT_PAYLOAD, operator, sqsPublisher, startControl, startGateway, startProcessor } from '../support/stack.js';

/**
 * Phase 3 gate (docs/architecture.md section 12, ADR 0007): "ordered projection and incomplete-state detection;
 * version-independent session read API". One OCPP 2.0.1 station and one OCPP 1.6 station use the same tag,
 * through two gateway replicas, the real queue and the Event Processor.
 */
const WAIT = { timeout: 15_000, interval: 100 };
const TAG = 'PHASE3TAG1';

describe('Phase 3 acceptance: OCPP 2.0.1 next to 1.6', () => {
  let db: TestDatabase;
  let queue: TestQueue;
  let control: Awaited<ReturnType<typeof startControl>>;
  let slow: Awaited<ReturnType<typeof delayingProxy>>;
  let gwA: Awaited<ReturnType<typeof startGateway>>;
  let gwB: Awaited<ReturnType<typeof startGateway>>;
  let processor: ReturnType<typeof startProcessor>;
  let op: ReturnType<typeof operator>;

  beforeAll(async () => {
    db = await createTestDatabase();
    queue = await createTestQueue();
    control = await startControl(db.pool);
    slow = await delayingProxy(control.url, ['/internal/ocpp/transaction-event']);
    gwA = await startGateway(slow.url, { transactionEventTimeoutMs: 300 }, { publisher: sqsPublisher(SQS_ENDPOINT, queue.url) });
    gwB = await startGateway(control.url, {}, { publisher: sqsPublisher(SQS_ENDPOINT, queue.url) });
    processor = startProcessor(SQS_ENDPOINT, queue.url, control.url);
    op = operator(control.url);
  });
  afterAll(async () => {
    await processor.stop();
    await Promise.all([gwA.server.stop(), gwB.server.stop()]);
    await slow.close();
    await control.app.close();
    await queue.drop();
    await db.drop();
  });

  const drained = () => vi.waitFor(async () => expect(await queue.depth()).toEqual({ visible: 0, inFlight: 0 }), WAIT);
  const get = async <T>(path: string) => (await (await op.call('GET', path)).json()) as T;
  type View = Record<string, unknown> & { id: string; meterReadings: Array<{ value: string }>; missingSeqNos: number[] };
  const sessionOf = async (stationId: string) => {
    const { items } = await get<{ items: Array<{ id: string }> }>(`/api/v1/sessions?stationId=${stationId}`);
    expect(items).toHaveLength(1);
    return get<View>(`/api/v1/sessions/${items[0]!.id}`);
  };
  const outboxOf = async (sessionId: string) =>
    (await db.pool.query('SELECT event_type FROM messaging.outbox_event WHERE aggregate_id = $1 ORDER BY created_at', [sessionId])).rows.map(
      (r) => r.event_type as string,
    );

  it('meets the gate end to end', async () => {
    // Provisioning: one driver and tag, one station per protocol version.
    const driver = await (await op.call('POST', '/api/v1/drivers', { displayName: 'Phase 3' })).json() as { id: string };
    expect((await op.call('POST', `/api/v1/drivers/${driver.id}/tags`, { idTag: TAG })).status).toBe(201);
    const s201 = await op.createStation('ACC3-201');
    const s16 = await op.createStation('ACC3-16');

    // ---------- OCPP 2.0.1 ----------
    const a = await TestCharger.connect(gwA.port, 'ACC3-201', s201.password, { protocols: ['ocpp2.0.1'] });
    const b = await TestCharger.connect(gwB.port, 'ACC3-201', s201.password, { protocols: ['ocpp2.0.1', 'ocpp1.6'] });
    expect([a.ws.protocol, b.ws.protocol]).toEqual(['ocpp2.0.1', 'ocpp2.0.1']);
    const boot = { reason: 'PowerUp', chargingStation: { vendorName: 'ACME', model: 'Z2' } };
    expect((await a.call('BootNotification', boot))[2]).toMatchObject({ status: 'Accepted' });
    expect((await b.call('BootNotification', boot))[2]).toMatchObject({ status: 'Accepted' });
    expect((await a.call('Authorize', { idToken: { idToken: TAG, type: 'ISO14443' } }))[2]).toEqual({ idTokenInfo: { status: 'Accepted' } });
    expect((await b.call('StatusNotification', { timestamp: '2026-12-04T10:00:00Z', connectorStatus: 'Occupied', evseId: 1, connectorId: 1 }))[2]).toEqual({});

    const reading = (wh: number, minute: number, context = 'Sample.Periodic') => [
      { timestamp: `2026-12-04T10:${String(minute).padStart(2, '0')}:00Z`, sampledValue: [{ value: wh / 1000, context, unitOfMeasure: { unit: 'Wh', multiplier: 3 } }] },
    ];
    const ev = (eventType: string, seqNo: number, minute: number, wh: number, context?: string, extra: Record<string, unknown> = {}) => ({
      eventType, seqNo, timestamp: `2026-12-04T10:${String(minute).padStart(2, '0')}:00Z`,
      triggerReason: eventType === 'Ended' ? 'EVCommunicationLost' : eventType === 'Started' ? 'Authorized' : 'MeterValuePeriodic',
      transactionInfo: { transactionId: 'ACC3-TX-1', chargingState: eventType === 'Ended' ? 'Idle' : 'Charging', ...(eventType === 'Ended' && { stoppedReason: 'EVDisconnected' }) },
      evse: { id: 1, connectorId: 1 }, meterValue: reading(wh, minute, context), ...extra,
    });

    // Started: Control commits, the reply to replica A is lost; the resend through B returns the stored status.
    const started = ev('Started', 0, 1, 20_000, 'Transaction.Begin', { idToken: { idToken: TAG, type: 'ISO14443' } });
    slow.setDelayMs(800);
    expect((await a.call('TransactionEvent', started, 'st-1')).slice(0, 3)).toEqual([4, 'st-1', 'InternalError']);
    await new Promise((r) => setTimeout(r, 900));
    slow.setDelayMs(0);
    expect((await b.call('TransactionEvent', started, 'st-2'))[2]).toEqual({ idTokenInfo: { status: 'Accepted' } });

    // Updated seqNo 1 and 2, each sent through both replicas (duplicates).
    for (const [seq, wh] of [[1, 21_000], [2, 22_000]] as const) {
      expect((await a.call('TransactionEvent', ev('Updated', seq, 10 + seq, wh)))[2]).toEqual({});
      expect((await b.call('TransactionEvent', ev('Updated', seq, 10 + seq, wh)))[2]).toEqual({});
    }
    // Ended (seqNo 4) arrives before seqNo 3: ordered projection holds the end back and reports the gap.
    expect((await b.call('TransactionEvent', ev('Ended', 4, 30, 25_500, 'Transaction.End')))[2]).toEqual({});
    await drained();
    let s = await sessionOf('ACC3-201');
    expect(s).toMatchObject({ state: 'Active', completeness: 'Incomplete', missingSeqNos: [3], stoppedAt: null });
    expect(await outboxOf(s.id)).toEqual(['SessionStarted']);

    // The missing seqNo arrives: the projection catches up and completes the session.
    expect((await a.call('TransactionEvent', ev('Updated', 3, 20, 24_000)))[2]).toEqual({});
    await drained();
    s = await sessionOf('ACC3-201');
    expect(s).toMatchObject({
      ocppVersion: '2.0.1', transactionId: 'ACC3-TX-1', stationId: 'ACC3-201', evseId: 1, connectorId: 1, idTagHint: '****TAG1',
      authorizationStatus: 'Accepted', state: 'Completed', completeness: 'Complete', missingSeqNos: [],
      meterStartWh: 20_000, meterStopWh: 25_500, energyWh: 5_500, stoppedAt: '2026-12-04T10:30:00.000Z', stopReason: 'EVDisconnected',
    });
    expect(s.meterReadings.map((m) => m.value)).toEqual(['20000', '21000', '22000', '24000', '25500']);
    expect(await outboxOf(s.id)).toEqual(['SessionStarted', 'SessionEnded']);
    const s201Id = s.id;
    a.close();
    b.close();

    // ---------- OCPP 1.6, same tag ----------
    const c = await TestCharger.connect(gwB.port, 'ACC3-16', s16.password);
    expect((await c.call('BootNotification', BOOT_PAYLOAD))[2]).toMatchObject({ status: 'Accepted' });
    const st16 = await c.call('StartTransaction', { connectorId: 1, idTag: TAG, meterStart: 1_000, timestamp: '2026-12-04T11:00:00Z' });
    const transactionId = (st16[2] as { transactionId: number }).transactionId;
    expect(st16[2]).toEqual({ transactionId, idTagInfo: { status: 'Accepted' } });
    expect((await c.call('StopTransaction', { transactionId, meterStop: 3_000, timestamp: '2026-12-04T11:30:00Z', reason: 'Local' }))[2]).toEqual({});
    await drained();
    const v16 = await sessionOf('ACC3-16');
    expect(v16).toMatchObject({
      ocppVersion: '1.6', transactionId: String(transactionId), evseId: null, connectorId: 1, state: 'Completed', completeness: 'Complete',
      energyWh: 2_000, missingSeqNos: [],
    });
    expect(await outboxOf(v16.id)).toEqual(['SessionStarted', 'SessionEnded']);

    // ---------- Version-independent read API ----------
    const { items } = await get<{ items: Array<Record<string, unknown>> }>('/api/v1/sessions');
    const both = items.filter((x) => x['id'] === s201Id || x['id'] === v16.id);
    expect(both).toHaveLength(2);
    expect(Object.keys(both[0]!).sort()).toEqual(Object.keys(both[1]!).sort());
    expect(both.map((x) => typeof x['transactionId'])).toEqual(['string', 'string']);
    const connectors = await get<{ items: Array<Record<string, unknown>> }>('/api/v1/stations/ACC3-201/connectors');
    expect(connectors.items).toEqual([expect.objectContaining({ ocppVersion: '2.0.1', evseId: 1, connectorId: 1, status: 'Occupied' })]);

    // Nothing dead-lettered; the raw tag appears nowhere.
    expect(await queue.depth(queue.dlqUrl)).toEqual({ visible: 0, inFlight: 0 });
    const dump = await db.pool.query(
      `SELECT (SELECT coalesce(json_agg(e), '[]') FROM session.transaction_event e)::text
           || (SELECT coalesce(json_agg(o), '[]') FROM messaging.outbox_event o)::text
           || (SELECT coalesce(json_agg(s), '[]') FROM session.charging_session s)::text AS t`,
    );
    expect(dump.rows[0].t as string).not.toContain(TAG);
    expect(JSON.stringify([s, v16, items])).not.toContain(TAG);
    c.close();
  });
});
