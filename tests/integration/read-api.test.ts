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
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await c.call('StartTransaction', { connectorId: 1 + i, idTag: 'READTAG', meterStart: 100, timestamp: `2026-12-02T10:0${i}:00Z` });
      ids.push(String((r[2] as { transactionId: number }).transactionId));
    }
    type Page = { items: Array<Record<string, unknown> & { transactionId: string }>; nextBefore: string | null };
    const get = async (q: string) => (await (await op.call('GET', `/api/v1/sessions?${q}`)).json()) as Page;
    const all = await get('stationId=READ-1');
    expect(all.items.map((s) => s.transactionId)).toEqual([...ids].reverse());
    expect(all.nextBefore).toBeNull();
    // Version-independent shape (ADR 0007 R1): string transactionId, ocppVersion, evseId null for 1.6.
    expect(all.items[0]).toEqual({
      id: expect.any(String), ocppVersion: '1.6', transactionId: ids[2], stationId: 'READ-1', evseId: null, connectorId: 3,
      idTagHint: '****DTAG', authorizationStatus: 'Invalid', state: 'Active', completeness: 'Active',
      startedAt: '2026-12-02T10:02:00.000Z', stoppedAt: null, meterStartWh: 100, meterStopWh: null, energyWh: null, stopReason: null, reservationId: null,
    });
    // Keyset pagination over (startedAt, id) across pages.
    const p1 = await get('stationId=READ-1&limit=2');
    expect(p1.items.map((s) => s.transactionId)).toEqual([ids[2], ids[1]]);
    expect(p1.nextBefore).toEqual(expect.any(String));
    const p2 = await get(`stationId=READ-1&limit=2&before=${p1.nextBefore}`);
    expect(p2.items.map((s) => s.transactionId)).toEqual([ids[0]]);
    expect(p2.nextBefore).toBeNull();
    for (const bad of ['42', 'not-a-cursor', Buffer.from('2026|x').toString('base64url')]) {
      expect((await op.call('GET', `/api/v1/sessions?before=${bad}`)).status).toBe(400);
    }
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
    expect(detail).toMatchObject({ completeness: 'Active', energyWh: 1000, missingSeqNos: [], meterReadings: [expect.objectContaining({ value: '1.1', unit: 'kWh' })] });
    c.close();
  });

  it('returns connectors of a station and 404s for unknown ids', async () => {
    // 2.0.1 EVSE connectors are listed after the 1.6 connectors (ADR 0007 T5b); inserted directly until PR 5.
    await db.pool.query(
      `INSERT INTO station.evse_connector (station_id, evse_id, connector_id, status, status_at) VALUES ('READ-1', 1, 1, 'Occupied', '2026-12-02T11:00:00Z')`,
    );
    const res = (await (await op.call('GET', '/api/v1/stations/READ-1/connectors')).json()) as { items: Array<Record<string, unknown>> };
    expect(res.items.map((x) => [x['ocppVersion'], x['evseId'], x['connectorId']])).toEqual([['1.6', null, 1], ['1.6', null, 2], ['1.6', null, 3], ['2.0.1', 1, 1]]);
    expect(res.items[0]!['status']).toBeNull();
    expect(res.items[3]).toEqual({
      ocppVersion: '2.0.1', evseId: 1, connectorId: 1, status: 'Occupied', errorCode: null, info: null, vendorErrorCode: null,
      statusAt: '2026-12-02T11:00:00.000Z',
    });
    expect((await op.call('GET', '/api/v1/stations/NOPE/connectors')).status).toBe(404);
    expect((await op.call('GET', '/api/v1/sessions/00000000-0000-4000-8000-00000000ffff')).status).toBe(404);
    expect((await op.call('GET', '/api/v1/sessions/not-a-uuid')).status).toBe(400);
    expect((await op.call('GET', '/api/v1/sessions', undefined, 'wrong')).status).toBe(401);
  });
});
