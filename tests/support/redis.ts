import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Redis } from 'ioredis';

export const REDIS_URL = process.env['TEST_REDIS_URL'] ?? 'redis://127.0.0.1:6380';

/** Production Redis settings (environment parity rule E1, docs/ENVIRONMENTS.md). */
export const REDIS_CONFIG = JSON.parse(
  readFileSync(new URL('../../infrastructure/config/redis.json', import.meta.url), 'utf8'),
) as {
  engine: string;
  engineVersion: string;
  parameterGroupFamily: string;
  dockerImage: string;
  maxmemoryPolicy: string;
  nodeType: string;
  numCacheNodes: number;
  port: number;
};

export interface TestRedis {
  client: Redis;
  /** Unique per call of connectTestRedis(): every key a test writes must start with it. */
  prefix: string;
  /** `${prefix}${suffix}` */
  key(suffix: string): string;
  /** Deletes only this test's keys (SCAN + DEL). Never FLUSHALL: other test files run in parallel on the same Redis. */
  cleanup(): Promise<void>;
  /** cleanup(), then closes the connection. */
  drop(): Promise<void>;
}

/**
 * Connects to the test Redis and returns a client with a per-test key prefix.
 * Fails loudly (does not skip) if Redis is unreachable.
 *
 * Parity exceptions (rule E1): plain connection, no TLS and no AUTH (the container is bound to 127.0.0.1 only);
 * a single shared Redis with key prefixes instead of one instance per test file.
 * Tests must not change server-wide settings (CONFIG SET, FLUSHALL, SELECT of another database).
 */
export async function connectTestRedis(): Promise<TestRedis> {
  const client = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => null });
  client.on('error', () => undefined); // surfaced by connect() below, or by the failing command
  try {
    await client.connect();
    await client.ping();
  } catch (err) {
    client.disconnect();
    throw new Error(`Test Redis unreachable at ${REDIS_URL}. Run "npm run db:up".`, { cause: err });
  }
  const prefix = `csms-test:${randomBytes(5).toString('hex')}:`;
  const cleanup = async (): Promise<void> => {
    let cursor = '0';
    do {
      const [next, keys] = await client.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 200);
      cursor = next;
      if (keys.length > 0) await client.del(...keys);
    } while (cursor !== '0');
  };
  return {
    client,
    prefix,
    key: (suffix) => `${prefix}${suffix}`,
    cleanup,
    async drop() {
      try {
        await cleanup();
      } finally {
        client.disconnect();
      }
    },
  };
}
