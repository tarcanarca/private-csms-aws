import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import type { Pool } from '@csms/persistence';

export interface PoolFaults {
  /** Every connection attempt fails like an unreachable database. */
  connectFails: boolean;
  /** Statements run, but COMMIT fails (the transaction is rolled back). */
  commitFails: boolean;
}

/** Wraps a real pool and injects database faults on demand. */
export function faultyPool(real: Pool): { pool: Pool; faults: PoolFaults } {
  const faults: PoolFaults = { connectFails: false, commitFails: false };
  const down = () => Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });
  const pool = new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === 'connect') {
        return async () => {
          if (faults.connectFails) throw down();
          const client = await target.connect();
          const query = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
          client.query = (async (...args: unknown[]) => {
            if (faults.commitFails && args[0] === 'COMMIT') {
              await query('ROLLBACK');
              throw new Error('Failed to commit');
            }
            return query(...args);
          }) as typeof client.query;
          return client;
        };
      }
      if (prop === 'query') {
        return async (...args: unknown[]) => {
          if (faults.connectFails) throw down();
          return (target.query as (...a: unknown[]) => Promise<unknown>)(...args);
        };
      }
      return Reflect.get(target, prop, receiver) as unknown;
    },
  });
  return { pool, faults };
}

/**
 * A forwarding HTTP proxy that delays the response of the given paths (default boot) AFTER Control
 * has handled it. This reproduces "commit succeeded, response lost/late".
 */
export async function delayingProxy(
  targetUrl: string,
  delayedPaths: readonly string[] = ['/internal/ocpp/boot'],
): Promise<{ url: string; setDelayMs(n: number): void; close(): Promise<void> }> {
  let delayMs = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        const upstream = await fetch(targetUrl + (req.url ?? ''), {
          method: req.method ?? 'GET',
          headers: { authorization: req.headers.authorization ?? '', 'content-type': 'application/json' },
          ...(req.method === 'POST' && { body: Buffer.concat(chunks) }),
        });
        const body = await upstream.text();
        if (delayedPaths.includes(req.url ?? '') && delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        res.writeHead(upstream.status, { 'content-type': 'application/json' }).end(body);
      })();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    setDelayMs: (n) => void (delayMs = n),
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

/** A forwarding HTTP proxy that answers 503 while `down` is set, like an unavailable Control. */
export async function switchableProxy(targetUrl: string): Promise<{ url: string; setDown(v: boolean): void; hits(): number; close(): Promise<void> }> {
  let down = false;
  let hits = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      hits++;
      if (down) return void res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":{"code":"down","message":"down"}}');
      void (async () => {
        const upstream = await fetch(targetUrl + (req.url ?? ''), {
          method: req.method ?? 'GET',
          headers: { authorization: req.headers.authorization ?? '', 'content-type': 'application/json' },
          ...(req.method === 'POST' && { body: Buffer.concat(chunks) }),
        });
        res.writeHead(upstream.status, { 'content-type': 'application/json' }).end(await upstream.text());
      })();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    setDown: (v) => void (down = v),
    hits: () => hits,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

/**
 * A forwarding TCP proxy for a dependency such as Redis. While `down` is set it behaves like an unreachable host:
 * open connections are destroyed and new ones are closed at once. Switching it back on lets clients reconnect.
 * Use it instead of stopping the shared docker container, which other test files use at the same time.
 */
export async function tcpProxy(
  targetHost: string,
  targetPort: number,
): Promise<{ host: string; port: number; setDown(v: boolean): void; connections(): number; close(): Promise<void> }> {
  let down = false;
  let accepted = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    if (down) return void client.destroy();
    accepted++;
    const upstream = net.connect(targetPort, targetHost);
    sockets.add(client).add(upstream);
    const drop = () => {
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    client.on('error', drop).on('close', drop);
    upstream.on('error', drop).on('close', drop);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    host: '127.0.0.1',
    port: (server.address() as AddressInfo).port,
    setDown(v) {
      down = v;
      if (v) for (const s of sockets) s.destroy();
    },
    connections: () => accepted,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}
