import type { Redis } from 'ioredis';

/**
 * Station ownership lease (ADR 0008, Redis ownership). Redis holds only a routing hint; the fencing epoch itself
 * lives in PostgreSQL. Key: `<prefix>csms:lease:{stationId}`, a hash {gatewayInstanceId, connectionId, epoch} with a
 * PX TTL. The braces are a Redis Cluster hash tag. Every key a script touches is passed through KEYS.
 */
export const LEASE_KEY_NAMESPACE = 'csms:lease:';

export function leaseKey(stationId: string, keyPrefix = ''): string {
  return `${keyPrefix}${LEASE_KEY_NAMESPACE}{${stationId}}`;
}

export type RenewResult = 'ok' | 'superseded' | 'missing';

export interface Lease {
  gatewayInstanceId: string;
  connectionId: string;
  epoch: number;
}

// KEYS[1] lease key; ARGV: gatewayInstanceId, connectionId, epoch, ttlMs.
// Writes when the key is missing or holds a LOWER epoch. The same connection re-registering the same epoch is
// idempotent (it refreshes the TTL): a retry after a timed-out first attempt must not look like a supersede.
const REGISTER = `
local stored = redis.call('HMGET', KEYS[1], 'epoch', 'connectionId')
local new = tonumber(ARGV[3])
local write = false
if not stored[1] then
  write = true
elseif tonumber(stored[1]) < new then
  write = true
elseif tonumber(stored[1]) == new and stored[2] == ARGV[2] then
  write = true
end
if not write then return 0 end
redis.call('HSET', KEYS[1], 'gatewayInstanceId', ARGV[1], 'connectionId', ARGV[2], 'epoch', ARGV[3])
redis.call('PEXPIRE', KEYS[1], ARGV[4])
return 1
`;
// KEYS[1] lease key; ARGV: connectionId, ttlMs.
const RENEW = `
local stored = redis.call('HGET', KEYS[1], 'connectionId')
if not stored then return 'missing' end
if stored ~= ARGV[1] then return 'superseded' end
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return 'ok'
`;
// KEYS[1] lease key; ARGV: connectionId.
const RELEASE = `
if redis.call('HGET', KEYS[1], 'connectionId') == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;

interface LeaseCommands {
  csmsLeaseRegister(key: string, gatewayInstanceId: string, connectionId: string, epoch: number, ttlMs: number): Promise<number>;
  csmsLeaseRenew(key: string, connectionId: string, ttlMs: number): Promise<string>;
  csmsLeaseRelease(key: string, connectionId: string): Promise<number>;
}

export interface LeaseManagerOptions {
  ttlMs: number;
  /** Prepended to every key. Tests pass their per-test prefix (tests/support/redis.ts). */
  keyPrefix?: string;
}

/** Methods reject when Redis is unreachable or too slow; callers decide how to degrade. */
export class LeaseManager {
  private readonly cmd: LeaseCommands;
  private readonly prefix: string;
  constructor(
    redis: Redis,
    private readonly opts: LeaseManagerOptions,
  ) {
    this.prefix = opts.keyPrefix ?? '';
    redis.defineCommand('csmsLeaseRegister', { numberOfKeys: 1, lua: REGISTER });
    redis.defineCommand('csmsLeaseRenew', { numberOfKeys: 1, lua: RENEW });
    redis.defineCommand('csmsLeaseRelease', { numberOfKeys: 1, lua: RELEASE });
    this.cmd = redis as unknown as LeaseCommands;
  }
  /** True when written; false when a lease with an equal or higher epoch (of another connection) exists. */
  async register(stationId: string, gatewayInstanceId: string, connectionId: string, epoch: number): Promise<boolean> {
    return (
      (await this.cmd.csmsLeaseRegister(leaseKey(stationId, this.prefix), gatewayInstanceId, connectionId, epoch, this.opts.ttlMs)) === 1
    );
  }
  async renew(stationId: string, connectionId: string): Promise<RenewResult> {
    const r = await this.cmd.csmsLeaseRenew(leaseKey(stationId, this.prefix), connectionId, this.opts.ttlMs);
    if (r !== 'ok' && r !== 'superseded' && r !== 'missing') throw new Error(`unexpected renew result ${String(r)}`);
    return r;
  }
  /** True when this connection's lease was deleted. */
  async release(stationId: string, connectionId: string): Promise<boolean> {
    return (await this.cmd.csmsLeaseRelease(leaseKey(stationId, this.prefix), connectionId)) === 1;
  }
}

/** For the Coordinator: who owns the station right now, or null when no lease exists. */
export async function readLease(redis: Redis, stationId: string, keyPrefix = ''): Promise<Lease | null> {
  const h = await redis.hgetall(leaseKey(stationId, keyPrefix));
  const epoch = Number(h['epoch']);
  if (!h['gatewayInstanceId'] || !h['connectionId'] || !Number.isInteger(epoch)) return null;
  return { gatewayInstanceId: h['gatewayInstanceId'], connectionId: h['connectionId'], epoch };
}
