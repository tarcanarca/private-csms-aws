import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectTestRedis, type TestRedis } from '../../../tests/support/redis.js';
import { LeaseManager, leaseKey, readLease } from './lease.js';

// Real Redis (docker compose redis, port 6380). Keys are isolated by the per-test prefix.
describe('LeaseManager Lua scripts', () => {
  let r: TestRedis;
  let leases: LeaseManager;
  beforeAll(async () => {
    r = await connectTestRedis();
    leases = new LeaseManager(r.client, { ttlMs: 60_000, keyPrefix: r.prefix });
  });
  afterAll(() => r.drop());

  it('uses a hash-tagged key under the prefix', () => {
    expect(leaseKey('CP-1', 'p:')).toBe('p:csms:lease:{CP-1}');
  });

  it('register writes when missing, refuses an equal epoch of another connection, accepts a higher one', async () => {
    expect(await leases.register('R1', 'gw-a', 'conn-1', 5)).toBe(true);
    expect(await readLease(r.client, 'R1', r.prefix)).toEqual({ gatewayInstanceId: 'gw-a', connectionId: 'conn-1', epoch: 5 });
    expect(await leases.register('R1', 'gw-b', 'conn-2', 5)).toBe(false);
    expect(await leases.register('R1', 'gw-b', 'conn-2', 4)).toBe(false);
    expect(await readLease(r.client, 'R1', r.prefix)).toMatchObject({ connectionId: 'conn-1', epoch: 5 });
    expect(await leases.register('R1', 'gw-b', 'conn-2', 6)).toBe(true);
    expect(await readLease(r.client, 'R1', r.prefix)).toEqual({ gatewayInstanceId: 'gw-b', connectionId: 'conn-2', epoch: 6 });
  });

  it('register is idempotent for the same connection and epoch (retry after a timed-out write)', async () => {
    expect(await leases.register('R2', 'gw-a', 'conn-1', 3)).toBe(true);
    expect(await leases.register('R2', 'gw-a', 'conn-1', 3)).toBe(true);
  });

  it('sets the TTL on register and renew', async () => {
    await leases.register('R3', 'gw-a', 'conn-1', 1);
    const ttl = await r.client.pttl(leaseKey('R3', r.prefix));
    expect(ttl).toBeGreaterThan(50_000);
    expect(ttl).toBeLessThanOrEqual(60_000);
    await r.client.pexpire(leaseKey('R3', r.prefix), 1_000);
    expect(await leases.renew('R3', 'conn-1')).toBe('ok');
    expect(await r.client.pttl(leaseKey('R3', r.prefix))).toBeGreaterThan(50_000);
  });

  it('renew: ok for the owner, superseded for another connection (TTL untouched), missing without a key', async () => {
    await leases.register('R4', 'gw-a', 'conn-1', 2);
    expect(await leases.renew('R4', 'conn-1')).toBe('ok');
    await r.client.pexpire(leaseKey('R4', r.prefix), 5_000);
    expect(await leases.renew('R4', 'conn-OTHER')).toBe('superseded');
    expect(await r.client.pttl(leaseKey('R4', r.prefix))).toBeLessThanOrEqual(5_000);
    expect(await leases.renew('R-none', 'conn-1')).toBe('missing');
  });

  it('release deletes only the owner\'s lease', async () => {
    await leases.register('R5', 'gw-a', 'conn-1', 2);
    expect(await leases.release('R5', 'conn-OTHER')).toBe(false);
    expect(await readLease(r.client, 'R5', r.prefix)).not.toBeNull();
    expect(await leases.release('R5', 'conn-1')).toBe(true);
    expect(await readLease(r.client, 'R5', r.prefix)).toBeNull();
    expect(await leases.release('R5', 'conn-1')).toBe(false);
  });

  it('a lease expires after its TTL and can then be registered with the same epoch again', async () => {
    const short = new LeaseManager(r.client, { ttlMs: 100, keyPrefix: r.prefix });
    await short.register('R6', 'gw-a', 'conn-1', 9);
    await new Promise((res) => setTimeout(res, 250));
    expect(await short.renew('R6', 'conn-1')).toBe('missing');
    expect(await readLease(r.client, 'R6', r.prefix)).toBeNull();
    expect(await short.register('R6', 'gw-a', 'conn-1', 9)).toBe(true);
  });

  it('keys are isolated by prefix', async () => {
    const other = new LeaseManager(r.client, { ttlMs: 60_000, keyPrefix: `${r.prefix}other:` });
    await other.register('R7', 'gw-x', 'conn-x', 1);
    expect(await readLease(r.client, 'R7', r.prefix)).toBeNull();
    expect(await readLease(r.client, 'R7', `${r.prefix}other:`)).not.toBeNull();
  });

  it('rejects (does not hang) when Redis is unreachable', async () => {
    const dead = new Redis('redis://127.0.0.1:1', { commandTimeout: 200, maxRetriesPerRequest: 1, retryStrategy: () => null, lazyConnect: true });
    dead.on('error', () => undefined);
    await expect(new LeaseManager(dead, { ttlMs: 1000 }).register('R8', 'g', 'c', 1)).rejects.toThrow();
    dead.disconnect();
  });
});
