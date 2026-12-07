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
