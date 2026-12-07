import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const base = { CONTROL_BASE_URL: 'http://c', INTERNAL_API_TOKEN: 't', INBOUND_QUEUE_URL: 'http://q', AWS_REGION: 'eu-north-1' };

describe('loadConfig command settings (ADR 0008)', () => {
  it('defaults the CALL response timeout to 30 s and the claim timeout to 5 s', () => {
    const c = loadConfig(base);
    expect(c.commandResponseTimeoutMs).toBe(30_000);
    expect(c.commandClaimTimeoutMs).toBe(5_000);
  });
  it('reads overrides', () => {
    const c = loadConfig({ ...base, COMMAND_RESPONSE_TIMEOUT_MS: '1500', COMMAND_CLAIM_TIMEOUT_MS: '900' });
    expect(c.commandResponseTimeoutMs).toBe(1500);
    expect(c.commandClaimTimeoutMs).toBe(900);
  });
  it('rejects a non-positive or non-integer value', () => {
    expect(() => loadConfig({ ...base, COMMAND_RESPONSE_TIMEOUT_MS: '0' })).toThrow(/COMMAND_RESPONSE_TIMEOUT_MS/);
    expect(() => loadConfig({ ...base, COMMAND_RESPONSE_TIMEOUT_MS: 'abc' })).toThrow(/COMMAND_RESPONSE_TIMEOUT_MS/);
  });
});
describe('loadConfig ownership settings (ADR 0008)', () => {
  it('defaults: no Redis, lease 90 s / renew 30 s, Redis command timeout 1 s, generated instance id', () => {
    const c = loadConfig(base);
    expect(c.redisUrl).toBeUndefined();
    expect(c.leaseTtlMs).toBe(90_000);
    expect(c.leaseRenewMs).toBe(30_000);
    expect(c.redisCommandTimeoutMs).toBe(1_000);
    expect(c.gatewayInstanceId.length).toBeGreaterThan(8);
  });
  it('reads overrides', () => {
    const c = loadConfig({ ...base, REDIS_URL: 'redis://r:6379', LEASE_TTL_MS: '5000', LEASE_RENEW_MS: '1000', GATEWAY_INSTANCE_ID: 'gw-a', REDIS_COMMAND_TIMEOUT_MS: '250' });
    expect(c).toMatchObject({ redisUrl: 'redis://r:6379', leaseTtlMs: 5000, leaseRenewMs: 1000, gatewayInstanceId: 'gw-a', redisCommandTimeoutMs: 250 });
  });
  it('rejects a renew interval that is not below the TTL', () => {
    expect(() => loadConfig({ ...base, LEASE_TTL_MS: '1000', LEASE_RENEW_MS: '1000' })).toThrow(/LEASE_RENEW_MS/);
  });
});
