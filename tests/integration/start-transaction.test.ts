import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestCharger } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { delayingProxy, faultyPool } from '../support/faults.js';
import { BOOT_PAYLOAD, operator, startControl, startGateway } from '../support/stack.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('StartTransaction: natural-key recovery and transactional outbox', () => {
  let db: TestDatabase;
  let faulty: ReturnType<typeof faultyPool>;
  let control: Awaited<ReturnType<typeof startControl>>;
  let gw: Array<Awaited<ReturnType<typeof startGateway>>>;
  let op: ReturnType<typeof operator>;
  let n = 0;
  let tagId = '';
  const GOOD_TAG = 'STARTTAG01';

  beforeAll(async () => {
    db = await createTestDatabase();
    faulty = faultyPool(db.pool);
    control = await startControl(faulty.pool);
    gw = [await startGateway(control.url), await startGateway(control.url)];
    op = operator(control.url);
    const d = (await (await op.call('POST', '/api/v1/drivers', { displayName: 'Starter' })).json()) as { id: string };
    const t = (await (await op.call('POST', `/api/v1/drivers/${d.id}/tags`, { idTag: GOOD_TAG })).json()) as { id: string };
    tagId = t.id;
  });
  afterAll(async () => {
    await Promise.all(gw.map((g) => g.server.stop()));
    await control.app.close();
    await db.drop();
  });

  const station = async () => {
    const stationId = `ST-${++n}`;
    const { password } = await op.createStation(stationId);
    return { stationId, password };
  };
  const counts = async (stationId: string) => {
    const s = await db.pool.query('SELECT count(*)::int AS n FROM session.charging_session WHERE station_id = $1', [stationId]);
    const o = await db.pool.query(
      `SELECT count(*)::int AS n FROM messaging.outbox_event e JOIN session.charging_session s ON s.id = e.aggregate_id
        WHERE s.station_id = $1 AND e.event_type = 'SessionStarted'`,
      [stationId],
    );
    const orphan = await db.pool.query(
      `SELECT count(*)::int AS n FROM messaging.outbox_event e
        WHERE NOT EXISTS (SELECT 1 FROM session.charging_session s WHERE s.id = e.aggregate_id)`,
    );
    return { sessions: s.rows[0].n as number, outbox: o.rows[0].n as number, orphanOutbox: orphan.rows[0].n as number };
  };
  const start = (over: Record<string, unknown> = {}) => ({
    connectorId: 1, idTag: GOOD_TAG, meterStart: 1000, timestamp: new Date(Date.UTC(2026, 11, 2, 10, 0, n)).toISOString(), ...over,
  });

  it('creates one session and one SessionStarted outbox row, committed before the reply', async () => {
    const { stationId, password } = await station();
    const c = await TestCharger.connect(gw[0]!.port, stationId, password);
    await c.call('BootNotification', BOOT_PAYLOAD);
    const reply = await c.call('StartTransaction', start(), 's1');
    expect(reply[0]).toBe(3);
    expect(reply[2]).toMatchObject({ transactionId: expect.any(Number), idTagInfo: { status: 'Accepted' } });
    expect(await counts(stationId)).toEqual({ sessions: 1, outbox: 1, orphanOutbox: 0 });
    const { rows } = await db.pool.query('SELECT * FROM session.charging_session WHERE station_id = $1', [stationId]);
    expect(rows[0]).toMatchObject({ state: 'Active', authorization_status: 'Accepted', id_tag_hint: '****AG01' });
    expect(JSON.stringify(rows[0])).not.toContain(GOOD_TAG);
    const conn = await db.pool.query('SELECT connector_id FROM station.connector WHERE station_id = $1', [stationId]);
    expect(conn.rows).toEqual([{ connector_id: 1 }]);
    c.close();
  });

  it('a resend through the other replica on a new connection with a new message id returns the same transactionId', async () => {
    const { stationId, password } = await station();
    const payload = start();
    const a = await TestCharger.connect(gw[0]!.port, stationId, password);
    const first = await a.call('StartTransaction', payload, 'first');
    a.close();
    const b = await TestCharger.connect(gw[1]!.port, stationId, password);
    const again = await b.call('StartTransaction', payload, 'second');
    expect(again[2]).toEqual(first[2]);
    expect(await counts(stationId)).toMatchObject({ sessions: 1, outbox: 1 });
    b.close();
  });

  it('concurrent identical starts through both replicas create exactly one session', async () => {
    const { stationId, password } = await station();
    const payload = start();
    const chargers = await Promise.all([
      TestCharger.connect(gw[0]!.port, stationId, password),
      TestCharger.connect(gw[1]!.port, stationId, password),
    ]);
    const replies = await Promise.all(chargers.map((c, i) => c.call('StartTransaction', payload, `c${i}`)));
    expect(replies[0]![2]).toEqual(replies[1]![2]);
    expect(await counts(stationId)).toMatchObject({ sessions: 1, outbox: 1 });
    chargers.forEach((c) => c.close());
  });

  it('a different start (new timestamp) is a new session with a new transactionId', async () => {
    const { stationId, password } = await station();
    const c = await TestCharger.connect(gw[0]!.port, stationId, password);
    const one = await c.call('StartTransaction', start({ timestamp: '2026-12-02T11:00:00Z' }));
    const two = await c.call('StartTransaction', start({ timestamp: '2026-12-02T12:00:00Z' }));
    expect((one[2] as { transactionId: number }).transactionId).not.toBe((two[2] as { transactionId: number }).transactionId);
    expect((await counts(stationId)).sessions).toBe(2);
    c.close();
  });

  it('an unknown or blocked tag still creates the session, flagged Invalid', async () => {
    const { stationId, password } = await station();
    const c = await TestCharger.connect(gw[0]!.port, stationId, password);
    const reply = await c.call('StartTransaction', start({ idTag: 'NOBODY' }));
    expect(reply[2]).toMatchObject({ idTagInfo: { status: 'Invalid' } });
    const { rows } = await db.pool.query('SELECT authorization_status FROM session.charging_session WHERE station_id = $1', [stationId]);
    expect(rows).toEqual([{ authorization_status: 'Invalid' }]);

    await op.call('POST', `/api/v1/tags/${tagId}/block`, { rowVersion: 1 });
    try {
      const blocked = await c.call('StartTransaction', start({ timestamp: '2026-12-02T13:00:00Z' }));
      expect(blocked[2]).toMatchObject({ idTagInfo: { status: 'Invalid' } }); // FOLLOW-UP(ADR-0006 F1): Blocked
    } finally {
      await op.call('POST', `/api/v1/tags/${tagId}/unblock`, { rowVersion: 2 });
    }
    // The stored status is what a resend returns, even after the tag changes.
    const resend = await c.call('StartTransaction', start({ timestamp: '2026-12-02T13:00:00Z' }));
    expect(resend[2]).toMatchObject({ idTagInfo: { status: 'Invalid' } });
    c.close();
  });

  it('COMMIT failure: CALLERROR, zero sessions and zero outbox rows; the retry succeeds', async () => {
    const { stationId, password } = await station();
    const c = await TestCharger.connect(gw[0]!.port, stationId, password);
    const payload = start();
    faulty.faults.commitFails = true;
    let failed;
    try {
      failed = await c.call('StartTransaction', payload, 'x1');
    } finally {
      faulty.faults.commitFails = false;
    }
    expect(failed.slice(0, 3)).toEqual([4, 'x1', 'InternalError']);
    expect(await counts(stationId)).toEqual({ sessions: 0, outbox: 0, orphanOutbox: 0 });
    const retry = await c.call('StartTransaction', payload, 'x2');
    expect(retry[2]).toMatchObject({ idTagInfo: { status: 'Accepted' } });
    expect(await counts(stationId)).toMatchObject({ sessions: 1, outbox: 1 });
    c.close();
  });

  it('commit-then-response-loss: the station sees CALLERROR, the resend returns the committed transactionId', async () => {
    const proxy = await delayingProxy(control.url, ['/internal/ocpp/start-transaction']);
    const slow = await startGateway(proxy.url, { startTransactionTimeoutMs: 200 });
    const { stationId, password } = await station();
    const payload = start();
    const c = await TestCharger.connect(slow.port, stationId, password);
    proxy.setDelayMs(600);
    const lost = await c.call('StartTransaction', payload, 'lost-1');
    expect(lost.slice(0, 3)).toEqual([4, 'lost-1', 'InternalError']);
    await sleep(700);
    const committed = await db.pool.query('SELECT transaction_id FROM session.charging_session WHERE station_id = $1', [stationId]);
    expect(committed.rows).toHaveLength(1); // Control committed although the station never saw the reply
    c.close();

    // The station reconnects (other replica) and resends with a new message id.
    const d = await TestCharger.connect(gw[1]!.port, stationId, password);
    const resend = await d.call('StartTransaction', payload, 'lost-2');
    expect(resend[2]).toMatchObject({ transactionId: committed.rows[0].transaction_id, idTagInfo: { status: 'Accepted' } });
    expect(await counts(stationId)).toMatchObject({ sessions: 1, outbox: 1 });
    d.close();
    await slow.server.stop();
    await proxy.close();
  });
});
