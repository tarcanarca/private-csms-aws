import { once } from 'node:events';
import { createLogger } from '@csms/observability';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { GatewayConfig } from './config.js';
import type { ControlPort } from './control-client.js';
import { GatewayServer } from './server.js';

const config = {
  port: 0, maxPayloadBytes: 64 * 1024, maxQueuedCalls: 1, pingIntervalMs: 60_000, drainTimeoutMs: 500, requireForwardedHttps: false,
} as GatewayConfig;
const auth = 'Basic ' + Buffer.from('CS-1:pw').toString('base64');
let servers: GatewayServer[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => s.stop()));
  servers = [];
});

async function start(authorize: ControlPort['authorize']) {
  const control = { authenticate: async () => true, authorize } as unknown as ControlPort;
  const logs: unknown[] = [];
  const logger = createLogger('test', 'silent');
  vi.spyOn(logger, 'child').mockReturnValue({ ...logger, info: () => undefined, error: () => undefined, warn: (...a: unknown[]) => void logs.push(a) } as never);
  const server = new GatewayServer(config, control, { publish: async () => undefined }, logger);
  servers.push(server);
  const port = await server.start();
  return { server, port, logs };
}
async function connect(port: number, protocol = 'ocpp1.6') {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ocpp/CS-1`, protocol, { headers: { Authorization: auth } });
  await once(ws, 'open');
  return ws;
}

describe('response frames in the gateway server (ADR 0008)', () => {
  it('processes a CALLRESULT while an inbound CALL is blocked in the chain and the backlog limit is reached', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((r) => (release = r));
    const { server, port } = await start(async () => {
      await blocked;
      return { status: 'Accepted' as const };
    });
    const ws = await connect(port);
    const conn = server.getConnection('CS-1')!;
    const pending = conn.pendingCalls.register('out-1', 5_000);
    ws.send(JSON.stringify([2, 'in-1', 'Authorize', { idTag: 'TAG' }])); // blocks the chain; maxQueuedCalls is 1
    await new Promise((r) => setTimeout(r, 50));
    ws.send(JSON.stringify([3, 'out-1', { status: 'Accepted' }]));
    await expect(pending).resolves.toEqual({ kind: 'result', payload: { status: 'Accepted' } });
    expect(ws.readyState).toBe(WebSocket.OPEN); // not closed by the backlog check
    release();
    ws.close();
  });

  it('routes a CALLERROR to the pending call', async () => {
    const { server, port } = await start(async () => ({ status: 'Accepted' as const }));
    const ws = await connect(port, 'ocpp2.0.1');
    const pending = server.getConnection('CS-1')!.pendingCalls.register('out-1', 5_000);
    ws.send(JSON.stringify([4, 'out-1', 'NotSupported', 'no', {}]));
    await expect(pending).resolves.toEqual({ kind: 'error', code: 'NotSupported', description: 'no' });
    ws.close();
  });

  it('ignores an unknown response without logging its payload, and keeps the connection', async () => {
    const { port, logs } = await start(async () => ({ status: 'Accepted' as const }));
    const ws = await connect(port);
    ws.send(JSON.stringify([3, 'nope', { secret: 'SECRETTAG0123' }]));
    await vi.waitFor(() => expect(logs.length).toBeGreaterThan(0));
    expect(JSON.stringify(logs)).not.toContain('SECRETTAG0123');
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.close();
  });

  it('fails all pending calls as connection_lost when the socket closes', async () => {
    const { server, port } = await start(async () => ({ status: 'Accepted' as const }));
    const ws = await connect(port);
    const pending = server.getConnection('CS-1')!.pendingCalls.register('out-1', 5_000);
    ws.terminate();
    await expect(pending).resolves.toEqual({ kind: 'connection_lost' });
    await vi.waitFor(() => expect(server.getConnection('CS-1')).toBeUndefined());
  });

  it('setEpoch applies only to the current connection', async () => {
    const { server, port } = await start(async () => ({ status: 'Accepted' as const }));
    const ws = await connect(port);
    const conn = server.getConnection('CS-1')!;
    expect(conn.epoch).toBeNull();
    expect(server.setEpoch('CS-1', '00000000-0000-4000-8000-000000000000', 4)).toBe(false);
    expect(server.setEpoch('CS-1', conn.connectionId, 4)).toBe(true);
    expect(server.getConnection('CS-1')!.epoch).toBe(4);
    ws.close();
  });
});
