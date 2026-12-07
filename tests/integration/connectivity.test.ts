import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestCharger } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createLogger } from '@csms/observability';
import { ConnectivityReporter, GatewayServer, HttpControlClient } from '@csms/ocpp-gateway';
import { BOOT_PAYLOAD, INTERNAL_TOKEN, NO_QUEUE, gatewayConfig, operator, startControl, startGateway } from '../support/stack.js';

describe('Persisted connectivity (ADR 0001 A2)', () => {
  let db: TestDatabase;
  let control: Awaited<ReturnType<typeof startControl>>;
  let gw: Array<Awaited<ReturnType<typeof startGateway>>>;
  let op: ReturnType<typeof operator>;
  let n = 0;
  const id = (p: string) => `${p}-${++n}`;

  const state = async (stationId: string) =>
    (
      await db.pool.query<{ conn: string | null; seen: Date | null; changed: Date | null }>(
        'SELECT connected_connection_id AS conn, last_seen_at AS seen, connectivity_changed_at AS changed FROM station.station WHERE station_id = $1',
        [stationId],
      )
    ).rows[0]!;

  const report = (stationId: string, body: unknown) =>
    fetch(`${control.url}/internal/stations/${stationId}/connectivity`, {
      method: 'POST',
      headers: { authorization: `Bearer ${INTERNAL_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    db = await createTestDatabase();
    control = await startControl(db.pool);
    gw = [await startGateway(control.url), await startGateway(control.url)];
    op = operator(control.url);
  });
  afterAll(async () => {
    await Promise.all(gw.map((g) => g.server.stop()));
    await control.app.close();
    await db.drop();
  });

  it('records connect, shows the station online, and clears the connection on disconnect', async () => {
    const stationId = id('CP');
    const { password } = await op.createStation(stationId);
    expect(await op.getStation(stationId)).toMatchObject({ online: false, lastSeenAt: null });

    const c = await TestCharger.connect(gw[0]!.port, stationId, password);
    await vi.waitFor(async () => expect((await state(stationId)).conn).not.toBeNull());
    expect(await op.getStation(stationId)).toMatchObject({ online: true, lastSeenAt: expect.any(String) });

    c.ws.close();
    await c.closed;
    await vi.waitFor(async () => expect((await state(stationId)).conn).toBeNull());
    expect((await state(stationId)).seen).not.toBeNull();
  });

  it('does not clear a newer connection when the old one disconnects late (reconnect via another replica)', async () => {
    const stationId = id('CP');
    const { password } = await op.createStation(stationId);
    const a = await TestCharger.connect(gw[0]!.port, stationId, password);
    await vi.waitFor(async () => expect((await state(stationId)).conn).not.toBeNull());
    const first = (await state(stationId)).conn;

    const b = await TestCharger.connect(gw[1]!.port, stationId, password);
    await vi.waitFor(async () => expect((await state(stationId)).conn).not.toBe(first));
    const second = (await state(stationId)).conn;
    expect(second).not.toBeNull();

    a.ws.close(); // old connection on replica 0 goes away after the new one is registered
    await a.closed;
    await new Promise((r) => setTimeout(r, 300));
    expect((await state(stationId)).conn).toBe(second);
    b.ws.close();
    await b.closed;
  });

  it('applies reordered reports safely: stale disconnect, stale connect, and last_seen never moves back', async () => {
    const stationId = id('CP');
    await op.createStation(stationId);
    const A = randomUUID();
    const B = randomUUID();
    const t = (s: number) => new Date(Date.UTC(2026, 11, 2, 10, 0, s)).toISOString();

    const first = await report(stationId, { event: 'connected', connectionId: A, at: t(10) });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ recorded: true, connectionEpoch: 1 });
    const second = await report(stationId, { event: 'connected', connectionId: B, at: t(20) });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ recorded: true, connectionEpoch: 2 });
    await report(stationId, { event: 'disconnected', connectionId: A, at: t(30) });
    expect((await state(stationId)).conn).toBe(B);
    const late = await report(stationId, { event: 'connected', connectionId: A, at: t(5) }); // arrives late
    expect(await late.json()).toEqual({ recorded: true, superseded: true });
    expect((await state(stationId)).conn).toBe(B);
    await report(stationId, { event: 'heartbeat', connectionId: B, at: t(1) }); // older than last seen
    expect((await state(stationId)).seen?.toISOString()).toBe(t(30));
    await report(stationId, { event: 'disconnected', connectionId: B, at: t(40) });
    expect((await state(stationId)).conn).toBeNull();
  });

  it('returns 404 for an unknown station, 400 for a bad body, 401 without the internal token', async () => {
    const body = { event: 'heartbeat', connectionId: randomUUID(), at: new Date().toISOString() };
    expect((await report('NOPE', body)).status).toBe(404);
    expect((await report('NOPE', { event: 'sleep' })).status).toBe(400);
    const res = await fetch(`${control.url}/internal/stations/NOPE/connectivity`, { method: 'POST' });
    expect(res.status).toBe(401);
  });

  it('keeps answering OCPP when connectivity reports fail', async () => {
    const stationId = id('CP');
    const { password } = await op.createStation(stationId);
    const config = gatewayConfig({ controlBaseUrl: control.url });
    const real = new HttpControlClient(control.url, INTERNAL_TOKEN, { authMs: 2_000, bootMs: 2_000 });
    const failing = Object.assign(Object.create(real) as HttpControlClient, {
      reportConnectivity: () => Promise.reject(new Error('connectivity down')),
    });
    const server = new GatewayServer(
      config,
      real,
      NO_QUEUE,
      createLogger('test', 'silent'),
      () => new Date(),
      new ConnectivityReporter(failing, createLogger('test', 'silent'), { throttleMs: 1 }),
    );
    const port = await server.start();
    const c = await TestCharger.connect(port, stationId, password);
    const reply = await c.call('BootNotification', BOOT_PAYLOAD);
    expect(reply[2]).toMatchObject({ status: 'Accepted' });
    expect((await state(stationId)).conn).toBeNull();
    c.ws.close();
    await server.stop();
  });
});
