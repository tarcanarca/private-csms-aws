/**
 * Environment parity rule E1 (docs/ENVIRONMENTS.md): the local and test Redis use the production ElastiCache
 * configuration from infrastructure/config/redis.json. This test fails when one copy drifts.
 * The live check needs the compose container ("npm run db:up") and is skipped, with a message, when it is unreachable.
 */
import { readFileSync } from 'node:fs';
import { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';
import { REDIS_URL } from '../support/redis.js';

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const cfg = JSON.parse(read('infrastructure/config/redis.json')) as Record<string, string | number>;

const reachable = await (async () => {
  const c = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => null });
  c.on('error', () => undefined);
  try {
    await c.connect();
    await c.ping();
    return true;
  } catch {
    console.warn(`[parity] Redis not reachable at ${REDIS_URL}: live maxmemory-policy check skipped. Run "npm run db:up".`);
    return false;
  } finally {
    c.disconnect();
  }
})();

describe('redis configuration parity (rule E1)', () => {
  it('docker-compose runs the shared image with the shared eviction policy', () => {
    const compose = read('docker-compose.yml');
    const block = /^ {2}redis:\n((?: {4}.*\n|\n)+)/m.exec(compose)?.[1];
    expect(block, 'redis service in docker-compose.yml').toBeDefined();
    expect(block).toContain(`image: ${cfg['dockerImage']}`);
    expect(block).toMatch(new RegExp(`"--maxmemory-policy",\\s*"${cfg['maxmemoryPolicy']}"`));
    expect(cfg['maxmemoryPolicy']).toBe('noeviction');
    expect(block).toContain(`:${cfg['port']}"`);
  });

  it('CI service container uses the shared image', () => {
    expect(read('.github/workflows/ci.yml')).toContain(`image: ${cfg['dockerImage']}`);
  });

  it('Terraform passes every setting from the shared file to the cache module', () => {
    const main = read('infrastructure/terraform/environments/dev/main.tf');
    expect(main).toContain('jsondecode(file("${path.module}/../../../config/redis.json"))');
    for (const key of ['engineVersion', 'parameterGroupFamily', 'maxmemoryPolicy', 'nodeType', 'numCacheNodes', 'port']) {
      expect(main).toContain(`local.redis.${key}`);
    }
    const mod = read('infrastructure/terraform/modules/cache/main.tf');
    expect(mod).toMatch(/name\s*=\s*"maxmemory-policy"\s*\n\s*value\s*=\s*var\.maxmemory_policy/);
  });

  it('test helper reads the shared file and keeps its documented exceptions', () => {
    const helper = read('tests/support/redis.ts');
    expect(helper).toContain('infrastructure/config/redis.json');
    expect(helper).toMatch(/Parity exceptions \(rule E1\)/);
    expect(helper).toMatch(/client\.scan\(/);
    expect(helper).not.toMatch(/client\.flush(all|db)\(/i);
  });

  it.skipIf(!reachable)('live container reports the shared maxmemory-policy', async () => {
    const c = new Redis(REDIS_URL);
    try {
      const res = (await c.config('GET', 'maxmemory-policy')) as string[];
      expect(res).toEqual(['maxmemory-policy', cfg['maxmemoryPolicy']]);
    } finally {
      c.disconnect();
    }
  });
});
