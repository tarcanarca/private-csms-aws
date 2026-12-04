import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestCharger } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { delayingProxy, faultyPool } from '../support/faults.js';
import { operator, startControl, startGateway } from '../support/stack.js';

// ADR 0007 T6 to T9, T12: TransactionEvent Started is synchronous; the session and its outbox row are committed
// before the reply, and a resend after a lost reply creates nothing new.
const V201 = { protocols: ['ocpp2.0.1'] };
const BOOT_201 = { reason: 'PowerUp', chargingStation: { vendorName: 'ACME', model: 'Z2' } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('OCPP 2.0.1 TransactionEvent Started', () => {
  let db: TestDatabase;
  let faulty: ReturnType<typeof faultyPool>;
  let control: Awaited<ReturnType<typeof startControl>>;
  let slow: Awaited<ReturnType<typeof delayingProxy>>;
  let gwSlow: Awaited<ReturnType<typeof startGateway>>;
  let gw: Array<Awaited<ReturnType<typeof startGateway>>>;
  let op: ReturnType<typeof operator>;
  let n = 0;
  const GOOD_TAG = 'V201START1';

  beforeAll(async () => {
    db = await createTestDatabase();
    faulty = faultyPool(db.pool);
    control = await startControl(faulty.pool);
    slow = await delayingProxy(control.url, ['/internal/ocpp/transaction-event']);
    gwSlow = await startGateway(slow.url, { transactionEventTimeoutMs: 300 });
    gw = [await startGateway(control.url), await startGateway(control.url)];
    op = operator(control.url);
    const d = (await (await op.call('POST', '/api/v1/drivers', { displayName: 'V201' })).json()) as { id: string };
    expect((await op.call('POST', `/api/v1/drivers/${d.id}/tags`, { idTag: GOOD_TAG })).status).toBe(201);
  });
  afterAll(async () => {
    await Promise.all([gwSlow, ...gw].map((g) => g.server.stop()));
    await slow.close();
    await control.app.close();
    await db.drop();
  });

  async function station() {
    const stationId = `V201TX-${++n}`;
    const { password } = await op.createStation(stationId);
    return { stationId, password };
  }
  async function connect(port: number, s: { stationId: string; password: string }) {
    const c = await TestCharger.connect(port, s.stationId, s.password, V201);
    expect((await c.call('BootNotification', BOOT_201))[2]).toMatchObject({ status: 'Accepted' });
    return c;
  }
  const started = (over: Record<string, unknown> = {}) => ({
    eventType: 'Started', timestamp: new Date(Date.UTC(2026, 11, 4, 10, 0, n)).toISOString(), triggerReason: 'Authorized', seqNo: 0,
    transactionInfo: { transactionId: `tx-${n}`, chargingState: 'EVConnected' }, evse: { id: 1, connectorId: 2 },
    idToken: { idToken: GOOD_TAG, type: 'ISO14443' },
    meterValue: [{ timestamp: '2026-12-04T10:00:00Z', sampledValue: [{ value: 12.5, context: 'Transaction.Begin', unitOfMeasure: { unit: 'kWh' } }] }],
    ...over,
  });
  const counts = async (stationId: string) => {
    const s = await db.pool.query(`SELECT count(*)::int AS n FROM session.charging_session WHERE station_id = $1`, [stationId]);
    const o = await db.pool.query(
      `SELECT count(*)::int AS n FROM messaging.outbox_event e JOIN session.charging_session s ON s.id = e.aggregate_id
        WHERE s.station_id = $1 AND e.event_type = 'SessionStarted'`,
      [stationId],
    );
    const ev = await db.pool.query(`SELECT count(*)::int AS n FROM session.transaction_event WHERE station_id = $1`, [stationId]);
    return { sessions: s.rows[0].n as number, outbox: o.rows[0].n as number, events: ev.rows[0].n as number };
  };
  const sessionsOf = async (stationId: string) =>
    ((await (await op.call('GET', `/api/v1/sessions?stationId=${stationId}`)).json()) as { items: Array<Record<string, unknown>> }).items;

  it('commits an Accepted session before the reply and exposes it in the version-independent read API', async () => {
    const s = await station();
    const c = await connect(gw[0]!.port, s);
    const reply = await c.call('TransactionEvent', started(), 't1');
    expect(reply).toEqual([3, 't1', { idTokenInfo: { status: 'Accepted' } }]);
    expect(await counts(s.stationId)).toEqual({ sessions: 1, outbox: 1, events: 1 });
    const [view] = await sessionsOf(s.stationId);
    expect(view).toMatchObject({
      ocppVersion: '2.0.1', transactionId: `tx-${n}`, evseId: 1, connectorId: 2, idTagHint: '****ART1', authorizationStatus: 'Accepted',
      state: 'Active', completeness: 'Active', meterStartWh: 12_500, stoppedAt: null,
    });
    const detail = (await (await op.call('GET', `/api/v1/sessions/${view!['id'] as string}`)).json()) as Record<string, unknown>;
    expect(detail).toMatchObject({ meterReadings: [expect.objectContaining({ value: '12.5', unit: 'kWh', context: 'Transaction.Begin' })], missingSeqNos: [] });
    const row = await db.pool.query(`SELECT transaction_id, charging_state FROM session.charging_session WHERE station_id = $1`, [s.stationId]);
    expect(row.rows[0]).toEqual({ transaction_id: null, charging_state: 'EVConnected' });
    const outbox = await db.pool.query(
      `SELECT e.payload FROM messaging.outbox_event e JOIN session.charging_session s ON s.id = e.aggregate_id WHERE s.station_id = $1`,
      [s.stationId],
    );
    expect(outbox.rows[0].payload).toMatchObject({ ocppVersion: '2.0.1', transactionId: `tx-${n}`, meterStartWh: 12_500 });
    expect(JSON.stringify(outbox.rows)).not.toContain(GOOD_TAG);
    c.close();
  });

  it('creates a session without authorization when Started carries no idToken', async () => {
    const s = await station();
    const c = await connect(gw[0]!.port, s);
    const bare: Record<string, unknown> = started();
    delete bare['idToken'];
    delete bare['meterValue'];
    expect((await c.call('TransactionEvent', bare, 't'))[2]).toEqual({});
    const [view] = await sessionsOf(s.stationId);
    expect(view).toMatchObject({ ocppVersion: '2.0.1', authorizationStatus: null, idTagHint: null, meterStartWh: null, energyWh: null });
    c.close();
  });

  it('answers Invalid for an unknown token and still records the session', async () => {
    const s = await station();
    const c = await connect(gw[0]!.port, s);
    expect((await c.call('TransactionEvent', started({ idToken: { idToken: 'UNKNOWN01', type: 'ISO14443' } })))[2]).toEqual({ idTokenInfo: { status: 'Invalid' } });
    expect((await sessionsOf(s.stationId))[0]).toMatchObject({ authorizationStatus: 'Invalid' });
    c.close();
  });

  it('recovers a lost reply: the resend through another replica returns the stored status and creates nothing new', async () => {
    const s = await station();
    const a = await connect(gwSlow.port, s);
    const b = await connect(gw[1]!.port, s);
    const payload = started();
    slow.setDelayMs(800);
    const lost = await a.call('TransactionEvent', payload, 'lost-1');
    expect(lost.slice(0, 3)).toEqual([4, 'lost-1', 'InternalError']);
    await sleep(900);
    slow.setDelayMs(0);
    expect(await counts(s.stationId)).toEqual({ sessions: 1, outbox: 1, events: 1 });
    const again = await b.call('TransactionEvent', payload, 'retry-2');
    expect(again).toEqual([3, 'retry-2', { idTokenInfo: { status: 'Accepted' } }]);
    expect(await counts(s.stationId)).toEqual({ sessions: 1, outbox: 1, events: 1 });
    a.close();
    b.close();
  });

  it('serializes concurrent identical Starts through two replicas into one session', async () => {
    const s = await station();
    const [a, b] = [await connect(gw[0]!.port, s), await connect(gw[1]!.port, s)];
    const payload = started();
    const replies = await Promise.all([a.call('TransactionEvent', payload, 'c1'), b.call('TransactionEvent', payload, 'c2')]);
    for (const r of replies) expect(r[2]).toEqual({ idTokenInfo: { status: 'Accepted' } });
    expect(await counts(s.stationId)).toEqual({ sessions: 1, outbox: 1, events: 1 });
    a.close();
    b.close();
  });

  it('answers CALLERROR and stores nothing when COMMIT fails', async () => {
    const s = await station();
    const c = await connect(gw[0]!.port, s);
    faulty.faults.commitFails = true;
    try {
      const reply = await c.call('TransactionEvent', started(), 'f1');
      expect(reply.slice(0, 3)).toEqual([4, 'f1', 'InternalError']);
    } finally {
      faulty.faults.commitFails = false;
    }
    expect(await counts(s.stationId)).toEqual({ sessions: 0, outbox: 0, events: 0 });
    const stream = await db.pool.query(`SELECT count(*)::int AS n FROM session.transaction_stream WHERE station_id = $1`, [s.stationId]);
    expect(stream.rows[0].n).toBe(0);
    c.close();
  });

  it('refuses a different Started for the same transaction (CALLERROR, nothing changes)', async () => {
    const s = await station();
    const c = await connect(gw[0]!.port, s);
    const payload = started();
    await c.call('TransactionEvent', payload);
    const other = await c.call('TransactionEvent', { ...payload, timestamp: '2026-12-04T11:11:11Z' }, 'x');
    expect(other.slice(0, 3)).toEqual([4, 'x', 'InternalError']);
    expect(await counts(s.stationId)).toEqual({ sessions: 1, outbox: 1, events: 1 });
    c.close();
  });

  it('does not acknowledge Updated when the inbound queue is unavailable (enqueue-before-ack)', async () => {
    const s = await station();
    const c = await connect(gw[0]!.port, s);
    const r = await c.call('TransactionEvent', started({ eventType: 'Updated', seqNo: 1, triggerReason: 'MeterValuePeriodic' }), 'u');
    expect(r.slice(0, 3)).toEqual([4, 'u', 'InternalError']);
    c.close();
  });
});
