import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestCharger } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { operator, startControl, startGateway } from '../support/stack.js';

describe('Operator read API: sessions and connectors', () => {
  let db: TestDatabase;
  let control: Awaited<ReturnType<typeof startControl>>;
  let gw: Awaited<ReturnType<typeof startGateway>>;
  let op: ReturnType<typeof operator>;

  beforeAll(async () => {
    db = await createTestDatabase();
    control = await startControl(db.pool);
    gw = await startGateway(control.url);
    op = operator(control.url);
  });
  afterAll(async () => {
    await gw.server.stop();
    await control.app.close();
    await db.drop();
  });

  it('lists sessions newest first with filters and a cursor; an active session reports energy from readings', async () => {
    const { password } = await op.createStation('READ-1');
    const c = await TestCharger.connect(gw.port, 'READ-1', password);
    const ids: number[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await c.call('StartTransaction', { connectorId: 1 + i, idTag: 'READTAG', meterStart: 100, timestamp: `2026-12-02T10:0${i}:00Z` });
      ids.push((r[2] as { transactionId: number }).transactionId);
    }
    const all = (await (await op.call('GET', '/api/v1/sessions?stationId=READ-1')).json()) as { items: Array<{ transactionId: number; completeness: string; energyWh: number | null; authorizationStatus: string }> };
    expect(all.items.map((s) => s.transactionId)).toEqual([...ids].reverse());
    expect(all.items[0]).toMatchObject({ completeness: 'Active', energyWh: null, authorizationStatus: 'Invalid' });
    const page = (await (await op.call('GET', `/api/v1/sessions?stationId=READ-1&limit=1&before=${ids[2]}`)).json()) as { items: Array<{ transactionId: number }> };
    expect(page.items.map((s) => s.transactionId)).toEqual([ids[1]]);
    const completed = (await (await op.call('GET', '/api/v1/sessions?stationId=READ-1&state=Completed')).json()) as { items: unknown[] };
    expect(completed.items).toEqual([]);

    // Active energy from the latest register reading (inserted directly; the async path is covered elsewhere).
    const sid = (await db.pool.query('SELECT id FROM session.charging_session WHERE transaction_id = $1', [ids[0]])).rows[0].id as string;
    await db.pool.query(
      `INSERT INTO session.meter_value (session_id, sampled_at, measurand, unit, value, value_numeric, fingerprint)
       VALUES ($1, '2026-12-02T10:10:00Z', 'Energy.Active.Import.Register', 'kWh', '1.1', 1.1, 'f1')`,
      [sid],
    );
    const detail = (await (await op.call('GET', `/api/v1/sessions/${sid}`)).json()) as Record<string, unknown>;
    expect(detail).toMatchObject({ completeness: 'Active', energyWh: 1000, meterReadings: [expect.objectContaining({ value: '1.1', unit: 'kWh' })] });
    c.close();
  });

  it('returns connectors of a station and 404s for unknown ids', async () => {
    const res = (await (await op.call('GET', '/api/v1/stations/READ-1/connectors')).json()) as { items: Array<{ connectorId: number; status: string | null }> };
    expect(res.items.map((x) => x.connectorId)).toEqual([1, 2, 3]);
    expect(res.items[0]!.status).toBeNull();
    expect((await op.call('GET', '/api/v1/stations/NOPE/connectors')).status).toBe(404);
    expect((await op.call('GET', '/api/v1/sessions/00000000-0000-4000-8000-00000000ffff')).status).toBe(404);
    expect((await op.call('GET', '/api/v1/sessions/not-a-uuid')).status).toBe(400);
    expect((await op.call('GET', '/api/v1/sessions', undefined, 'wrong')).status).toBe(401);
  });
});
