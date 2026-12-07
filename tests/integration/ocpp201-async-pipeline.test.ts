import { Writable } from 'node:stream';
import { createLogger } from '@csms/observability';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestCharger } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { SQS_ENDPOINT, createTestQueue, type TestQueue } from '../support/sqs.js';
import { operator, sqsPublisher, startControl, startGateway, startProcessor } from '../support/stack.js';

// ADR 0007 R2, T9 to T11: OCPP 2.0.1 Updated/Ended, StatusNotification and MeterValues through SQS.
// RELIABILITY: "Duplicate, reordered or missing TransactionEvent (OCPP 2.0.1)".
const WAIT = { timeout: 15_000, interval: 100 };
const V201 = { protocols: ['ocpp2.0.1'] };
const BOOT_201 = { reason: 'PowerUp', chargingStation: { vendorName: 'ACME', model: 'Z2' } };
const TAG = 'V201ASYNC1';

describe('OCPP 2.0.1 async pipeline: gateway -> SQS -> processor -> Control', () => {
  let db: TestDatabase;
  let queue: TestQueue;
  let control: Awaited<ReturnType<typeof startControl>>;
  let gw: Array<Awaited<ReturnType<typeof startGateway>>>;
  let processor: ReturnType<typeof startProcessor>;
  let op: ReturnType<typeof operator>;
  const logs: string[] = [];
  let n = 0;

  beforeAll(async () => {
    db = await createTestDatabase();
    // Parity exception (rule E1, tests/support/sqs.ts): 2 receives instead of 5. The only retry-related checks here
    // are where a conflicting event ends up; retry counts are covered in async-pipeline-redrive.test.ts.
    queue = await createTestQueue({ maxReceiveCount: 2 });
    const sink = new Writable({ write: (c: Buffer, _e, cb) => void (logs.push(c.toString()), cb()) });
    const logger = createLogger('test', 'trace', sink);
    control = await startControl(db.pool, { logger });
    const pub = () => sqsPublisher(SQS_ENDPOINT, queue.url);
    gw = [await startGateway(control.url, {}, { publisher: pub(), logger }), await startGateway(control.url, {}, { publisher: pub(), logger })];
    processor = startProcessor(SQS_ENDPOINT, queue.url, control.url);
    op = operator(control.url);
    const d = (await (await op.call('POST', '/api/v1/drivers', { displayName: 'Async 2.0.1' })).json()) as { id: string };
    expect((await op.call('POST', `/api/v1/drivers/${d.id}/tags`, { idTag: TAG })).status).toBe(201);
  });
  afterAll(async () => {
    await processor.stop();
    await Promise.all(gw.map((g) => g.server.stop()));
    await control.app.close();
    await queue.drop();
    await db.drop();
  });

  async function stationPair() {
    const stationId = `V201AS-${++n}`;
    const { password } = await op.createStation(stationId);
    const chargers = await Promise.all(gw.map((g) => TestCharger.connect(g.port, stationId, password, V201)));
    for (const c of chargers) expect((await c.call('BootNotification', BOOT_201))[2]).toMatchObject({ status: 'Accepted' });
    return { stationId, a: chargers[0]!, b: chargers[1]!, txId: `tx-${n}` };
  }
  const reading = (wh: number, at: string, context = 'Sample.Periodic') => [
    { timestamp: at, sampledValue: [{ value: wh, context, measurand: 'Energy.Active.Import.Register', unitOfMeasure: { unit: 'Wh' } }] },
  ];
  const tx = (txId: string, eventType: string, seqNo: number, extra: Record<string, unknown> = {}) => ({
    eventType, seqNo, timestamp: `2026-12-04T10:${String(10 + seqNo).padStart(2, '0')}:00Z`,
    triggerReason: eventType === 'Started' ? 'Authorized' : eventType === 'Ended' ? 'EVCommunicationLost' : 'MeterValuePeriodic',
    transactionInfo: { transactionId: txId, chargingState: eventType === 'Ended' ? 'Idle' : 'Charging', ...(eventType === 'Ended' && { stoppedReason: 'EVDisconnected' }) },
    evse: { id: 1, connectorId: 1 },
    ...extra,
  });
  const startedOf = (txId: string) => tx(txId, 'Started', 0, { idToken: { idToken: TAG, type: 'ISO14443' }, meterValue: reading(10_000, '2026-12-04T10:10:00Z', 'Transaction.Begin') });
  const updatedOf = (txId: string, seqNo: number, wh: number) => tx(txId, 'Updated', seqNo, { meterValue: reading(wh, `2026-12-04T10:${10 + seqNo}:00Z`) });
  const endedOf = (txId: string, seqNo: number, wh: number) => tx(txId, 'Ended', seqNo, { meterValue: reading(wh, `2026-12-04T10:${10 + seqNo}:00Z`, 'Transaction.End') });

  const ack = async (c: TestCharger, payload: unknown) => expect((await c.call('TransactionEvent', payload))[2]).toEqual({});
  const outcomes = async (stationId: string) =>
    (await db.pool.query(`SELECT outcome FROM messaging.inbox WHERE idempotency_key LIKE $1 ORDER BY processed_at`, [`2.0.1:${stationId}:%`])).rows.map((r) => r.outcome as string);
  const drained = () => vi.waitFor(async () => expect(await queue.depth()).toEqual({ visible: 0, inFlight: 0 }), WAIT);
  async function session(stationId: string) {
    const list = (await (await op.call('GET', `/api/v1/sessions?stationId=${stationId}`)).json()) as { items: Array<{ id: string }> };
    expect(list.items).toHaveLength(1);
    return (await (await op.call('GET', `/api/v1/sessions/${list.items[0]!.id}`)).json()) as Record<string, unknown> & { meterReadings: Array<{ value: string }> };
  }
  const outbox = async (stationId: string) =>
    (
      await db.pool.query(
        `SELECT e.event_type FROM messaging.outbox_event e JOIN session.charging_session s ON s.id = e.aggregate_id WHERE s.station_id = $1 ORDER BY e.created_at`,
        [stationId],
      )
    ).rows.map((r) => r.event_type as string);

  it('applies a duplicate Updated sent through two replicas once', async () => {
    const { stationId, a, b, txId } = await stationPair();
    expect((await a.call('TransactionEvent', startedOf(txId)))[2]).toEqual({ idTokenInfo: { status: 'Accepted' } });
    await ack(a, updatedOf(txId, 1, 11_000));
    await ack(b, updatedOf(txId, 1, 11_000));
    await drained();
    expect((await outcomes(stationId)).sort()).toEqual(['applied', 'duplicate']);
    const s = await session(stationId);
    expect(s.meterReadings.map((m) => m.value)).toEqual(['10000', '11000']);
    expect(s).toMatchObject({ state: 'Active', completeness: 'Active', energyWh: 1_000, missingSeqNos: [] });
    a.close();
    b.close();
  });

  it('shows Incomplete while a seqNo is missing before Ended, and Complete once it arrives', async () => {
    const { stationId, a, b, txId } = await stationPair();
    await a.call('TransactionEvent', startedOf(txId));
    await ack(a, updatedOf(txId, 1, 11_000));
    await ack(b, endedOf(txId, 3, 16_500)); // seqNo 2 is held back
    await drained();
    let s = await session(stationId);
    expect(s).toMatchObject({ state: 'Active', completeness: 'Incomplete', missingSeqNos: [2], stoppedAt: null });
    expect(await outbox(stationId)).toEqual(['SessionStarted']);
    await ack(a, updatedOf(txId, 2, 14_000));
    await drained();
    s = await session(stationId);
    expect(s).toMatchObject({
      ocppVersion: '2.0.1', transactionId: txId, state: 'Completed', completeness: 'Complete', missingSeqNos: [],
      meterStartWh: 10_000, meterStopWh: 16_500, energyWh: 6_500, stoppedAt: '2026-12-04T10:13:00.000Z', stopReason: 'EVDisconnected',
    });
    expect(s.meterReadings.map((m) => m.value)).toEqual(['10000', '11000', '14000', '16500']);
    expect(await outbox(stationId)).toEqual(['SessionStarted', 'SessionEnded']);
    expect(await outcomes(stationId)).toEqual(['applied', 'buffered', 'applied']);
    expect(await queue.depth(queue.dlqUrl)).toEqual({ visible: 0, inFlight: 0 });
    a.close();
    b.close();
  });

  it('keeps a session Incomplete when the gap never fills, without dead-lettering', async () => {
    const { stationId, a, b, txId } = await stationPair();
    await a.call('TransactionEvent', startedOf(txId));
    await ack(a, endedOf(txId, 4, 12_000));
    await drained();
    await new Promise((r) => setTimeout(r, 1_500));
    expect(await session(stationId)).toMatchObject({ state: 'Active', completeness: 'Incomplete', missingSeqNos: [1, 2, 3] });
    expect(await queue.depth(queue.dlqUrl)).toEqual({ visible: 0, inFlight: 0 });
    a.close();
    b.close();
  });

  it('buffers events that arrive before Started and applies them when it arrives', async () => {
    const { stationId, a, b, txId } = await stationPair();
    await ack(a, updatedOf(txId, 1, 10_400));
    await drained();
    expect(await outcomes(stationId)).toEqual(['buffered']);
    expect((await (await op.call('GET', `/api/v1/sessions?stationId=${stationId}`)).json()) as { items: unknown[] }).toEqual({ items: [], nextBefore: null });
    await b.call('TransactionEvent', startedOf(txId));
    expect((await session(stationId)).meterReadings.map((m) => m.value)).toEqual(['10000', '10400']);
    a.close();
    b.close();
  });

  it('dead-letters the same seqNo with a different payload and a second Ended with another seqNo', async () => {
    const { stationId, a, b, txId } = await stationPair();
    await a.call('TransactionEvent', startedOf(txId));
    await ack(a, updatedOf(txId, 1, 11_000));
    await drained();
    await ack(b, updatedOf(txId, 1, 99_999));
    await ack(a, endedOf(txId, 2, 12_000));
    // Not drained(): the conflicting Updated is invisible while it backs off, so the queue only empties after it is dead-lettered.
    await vi.waitFor(async () => expect(await session(stationId)).toMatchObject({ state: 'Completed', completeness: 'Complete' }), WAIT);
    await ack(b, endedOf(txId, 7, 12_000));
    await vi.waitFor(async () => expect((await queue.depth(queue.dlqUrl)).visible).toBe(2), { timeout: 20_000, interval: 200 });
    const s = await session(stationId);
    expect(s).toMatchObject({ completeness: 'Complete', meterStopWh: 12_000 });
    expect(s.meterReadings.map((m) => m.value)).not.toContain('99999');
    expect(logs.join('')).toContain('conflicting inbound event');
    await queue.purge();
    a.close();
    b.close();
  });

  it('applies a newer EVSE connector status and ignores a stale one; standalone MeterValues are not stored', async () => {
    const { stationId, a, b } = await stationPair();
    const status = (connectorStatus: string, timestamp: string) => ({ timestamp, connectorStatus, evseId: 1, connectorId: 1 });
    expect((await a.call('StatusNotification', status('Occupied', '2026-12-04T10:01:00Z')))[2]).toEqual({});
    await drained();
    expect((await b.call('StatusNotification', status('Available', '2026-12-04T10:00:00Z')))[2]).toEqual({});
    expect((await a.call('MeterValues', { evseId: 0, meterValue: reading(5, '2026-12-04T10:02:00Z') }))[2]).toEqual({});
    await drained();
    const connectors = (await (await op.call('GET', `/api/v1/stations/${stationId}/connectors`)).json()) as { items: unknown[] };
    expect(connectors.items).toEqual([
      expect.objectContaining({ ocppVersion: '2.0.1', evseId: 1, connectorId: 1, status: 'Occupied', statusAt: '2026-12-04T10:01:00.000Z' }),
    ]);
    expect(await outcomes(stationId)).toEqual(['applied', 'stale', 'no_transaction']);
    a.close();
    b.close();
  });

  it('answers an Updated that carries an idToken with {} and never queues, stores or logs the token (ADR 0007 F1)', async () => {
    const { stationId, a, b, txId } = await stationPair();
    const startedNoToken: Record<string, unknown> = startedOf(txId);
    delete startedNoToken['idToken'];
    expect((await a.call('TransactionEvent', startedNoToken))[2]).toEqual({});
    const late = { ...updatedOf(txId, 1, 10_500), triggerReason: 'Authorized', idToken: { idToken: 'LATETOKEN99', type: 'ISO14443' } };
    expect((await a.call('TransactionEvent', late))[2]).toEqual({});
    await drained();
    const s = await session(stationId);
    expect(s).toMatchObject({ authorizationStatus: null, idTagHint: null });
    const stored = await db.pool.query(`SELECT payload::text AS p FROM session.transaction_event WHERE station_id = $1`, [stationId]);
    expect(stored.rows.map((r) => r.p as string).join('')).not.toContain('LATETOKEN99');
    expect(logs.join('')).not.toContain('LATETOKEN99');
    expect(logs.join('')).not.toContain(TAG);
    a.close();
    b.close();
  });
});
