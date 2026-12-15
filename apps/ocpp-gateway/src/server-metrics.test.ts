import { once } from 'node:events';
import { createLogger } from '@csms/observability';
import { startTestMetrics } from '@csms/observability/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { GatewayConfig } from './config.js';
import type { ControlPort } from './control-client.js';
import { ControlUnavailableError } from './control-client.js';
import { GatewayServer, closeReason } from './server.js';

const config = { port: 0, maxPayloadBytes: 64 * 1024, maxQueuedCalls: 4, pingIntervalMs: 60_000, drainTimeoutMs: 500, requireForwardedHttps: false } as GatewayConfig;
const basic = (user: string, pw = 'pw') => 'Basic ' + Buffer.from(`${user}:${pw}`).toString('base64');
let servers: GatewayServer[] = [];
const metrics = { m: undefined as ReturnType<typeof startTestMetrics> | undefined };
beforeAll(() => void (metrics.m = startTestMetrics()));
afterAll(async () => metrics.m?.stop());
beforeEach(async () => metrics.m!.reset());
afterEach(async () => {
  await Promise.all(servers.map((s) => s.stop()));
  servers = [];
});

async function start(control: Partial<ControlPort> = {}) {
  const server = new GatewayServer(config, { authenticate: async () => true, ...control } as ControlPort, { publish: async () => undefined }, createLogger('test', 'silent'));
  servers.push(server);
  return { server, port: await server.start() };
}
/** Resolves when a refused handshake ends. `events.once(ws, 'close')` would reject on the error ws emits for a non-101 answer. */
const closed = (ws: WebSocket) => new Promise<void>((resolve) => (ws.on('error', () => undefined), ws.on('close', () => resolve())));
const connections = (labels: Record<string, string>) => metrics.m!.total('csms.gateway.connections.total', labels);

describe('closeReason', () => {
  it.each([
    [1000, 'normal'],
    [1001, 'normal'],
    [1005, 'normal'],
    [4000, 'superseded'],
    [1006, 'abnormal'],
    [1008, 'abnormal'],
  ] as const)('%i -> %s', (code, reason) => expect(closeReason(code)).toBe(reason));
});

describe('gateway connection metrics', () => {
  it('counts a connection and its disconnect, with the protocol version and a bounded reason', async () => {
    const { port } = await start();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ocpp/CS-1`, 'ocpp2.0.1', { headers: { Authorization: basic('CS-1') } });
    await once(ws, 'open');
    expect(await connections({ outcome: 'connected', ocppVersion: '2.0.1' })).toBe(1);
    ws.close(1000);
    await vi.waitFor(async () => expect(await connections({ outcome: 'disconnected', ocppVersion: '2.0.1', reason: 'normal' })).toBe(1));
  });

  it('counts refused handshakes by reason and never by station', async () => {
    const { port } = await start({ authenticate: async () => false });
    const refused = async (path: string, protocol: string, auth?: string) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, protocol, auth ? { headers: { Authorization: auth } } : {});
      await closed(ws);
    };
    await refused('/ocpp/CS-1', 'ocpp1.6', basic('CS-1'));
    await refused('/ocpp/CS-2', 'ocpp1.6');
    await refused('/ocpp/CS-3', 'unknown-protocol', basic('CS-3'));
    await refused('/elsewhere', 'ocpp1.6', basic('CS-4'));
    const points = await metrics.m!.read('csms.gateway.connections.total');
    const byReason = Object.fromEntries(points.filter((p) => p.labels['outcome'] === 'rejected').map((p) => [p.labels['reason'], p.value]));
    expect(byReason).toEqual({ auth_failed: 1, credentials_missing: 1, no_subprotocol: 1, bad_station_id: 1 });
    for (const p of points) expect(Object.keys(p.labels).sort()).not.toContain('stationId');
  });

  it('counts a handshake refused because Control could not authenticate', async () => {
    const { port } = await start({ authenticate: async () => { throw new ControlUnavailableError('down'); } });
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ocpp/CS-1`, 'ocpp1.6', { headers: { Authorization: basic('CS-1') } });
    await closed(ws);
    expect(await connections({ outcome: 'rejected', reason: 'auth_unavailable' })).toBe(1);
  });

  it('a second connection from the same station supersedes the first, and the first is counted as superseded', async () => {
    const { port } = await start();
    const open = async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ocpp/CS-1`, 'ocpp1.6', { headers: { Authorization: basic('CS-1') } });
      await once(ws, 'open');
      return ws;
    };
    const first = await open();
    const second = await open();
    await once(first, 'close');
    // The client sees the close before the server has handled its own close event, so wait for the count.
    await vi.waitFor(async () => expect(await connections({ outcome: 'disconnected', reason: 'superseded' })).toBe(1));
    second.close();
  });
});
