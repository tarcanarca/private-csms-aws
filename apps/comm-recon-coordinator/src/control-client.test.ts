import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpControlClient } from './control-client.js';

const seen: IncomingMessage[] = [];
let server: ReturnType<typeof createServer>;
let base: string;
beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push(req);
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/sweep')) return void res.end(JSON.stringify({ expired: 1, indeterminate: 0, failed: 0 }));
    if (req.url?.includes('404')) { res.statusCode = 404; return void res.end('{}'); }
    if (req.url?.includes('500')) { res.statusCode = 500; return void res.end('{}'); }
    res.end(JSON.stringify({ id: '00000000-0000-4000-8000-000000000001', stationId: 'CP-1', commandType: 'RemoteStart', state: 'Queued', expiresAt: 'x', createdAt: 'y' }));
  });
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe('HttpControlClient', () => {
  const c = () => new HttpControlClient(base, 'tok', 1000);
  it('posts the sweep with a bearer token, no content-type and no body', async () => {
    expect(await c().sweep()).toEqual({ expired: 1, indeterminate: 0, failed: 0 });
    const req = seen.at(-1)!;
    expect(req.method).toBe('POST');
    expect(req.headers['authorization']).toBe('Bearer tok');
    expect(req.headers['content-type']).toBeUndefined();
  });
  it('maps 404 to null and other failures to errors', async () => {
    expect(await c().getCommand('404')).toBeNull();
    await expect(c().getCommand('500')).rejects.toThrow('500');
    expect((await c().getCommand('ok'))?.state).toBe('Queued');
  });
});
