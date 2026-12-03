import { createLogger } from '@csms/observability';
import { Writable } from 'node:stream';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { buildApp } from './app.js';

describe('request logging', () => {
  it('does not log /healthz but logs other requests', async () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const app = buildApp({
      pool: new pg.Pool(), // never connects: only /healthz and an unknown route are hit
      config: { internalApiToken: 't', operatorApiToken: 't', idTagPepper: 'p'.repeat(32) } as never,
      logger: createLogger('test', 'info', sink),
    });
    expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
    expect(lines).toEqual([]);
    await app.inject({ method: 'GET', url: '/no-such-route' });
    expect(lines.join('')).toContain('incoming request');
    await app.close();
  });
});
