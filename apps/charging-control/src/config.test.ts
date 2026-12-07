import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const base = {
  DATABASE_URL: 'postgres://x',
  INTERNAL_API_TOKEN: 'a',
  OPERATOR_API_TOKEN: 'b',
  IDTAG_PEPPER: 'p'.repeat(32),
};

describe('loadConfig IDTAG_PEPPER', () => {
  it('accepts a pepper of 32 bytes', () => {
    expect(loadConfig(base).idTagPepper).toBe(base.IDTAG_PEPPER);
  });
  it('requires the pepper', () => {
    expect(() => loadConfig({ ...base, IDTAG_PEPPER: '' })).toThrow(/IDTAG_PEPPER/);
  });
  it('refuses a pepper shorter than 32 bytes', () => {
    expect(() => loadConfig({ ...base, IDTAG_PEPPER: 'p'.repeat(31) })).toThrow(/at least 32 bytes/);
  });
});

describe('loadConfig command timings (ADR 0008)', () => {
  it('uses the ADR defaults', () => {
    expect(loadConfig(base).commandTimings).toMatchObject({
      ttlDefaultSeconds: 120, responseTimeoutMs: 30_000, matchWindowMs: 120_000, staleDispatchThresholdMs: 60_000,
    });
  });
  it('reads overrides and derives the stale threshold from the response timeout', () => {
    const t = loadConfig({ ...base, COMMAND_TTL_DEFAULT_SECONDS: '60', COMMAND_RESPONSE_TIMEOUT_MS: '10000', COMMAND_MATCH_WINDOW_MS: '5000' }).commandTimings;
    expect([t.ttlDefaultSeconds, t.matchWindowMs, t.staleDispatchThresholdMs]).toEqual([60, 5000, 40_000]);
    expect(loadConfig({ ...base, COMMAND_STALE_DISPATCH_MS: '99' }).commandTimings.staleDispatchThresholdMs).toBe(99);
  });
  it('rejects a default TTL outside the operator range and non-integers', () => {
    expect(() => loadConfig({ ...base, COMMAND_TTL_DEFAULT_SECONDS: '10' })).toThrow(/COMMAND_TTL_DEFAULT_SECONDS/);
    expect(() => loadConfig({ ...base, COMMAND_MATCH_WINDOW_MS: 'x' })).toThrow(/COMMAND_MATCH_WINDOW_MS/);
  });
});
