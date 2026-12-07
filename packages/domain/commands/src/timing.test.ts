import { describe, expect, it } from 'vitest';
import { DEFAULT_COMMAND_TIMINGS as T, resolveTtlSeconds } from './index.js';

describe('timings', () => {
  it('match ADR 0008 defaults', () => {
    expect(T.ttlDefaultSeconds).toBe(120);
    expect([T.ttlMinSeconds, T.ttlMaxSeconds]).toEqual([30, 900]);
    expect(T.responseTimeoutMs).toBe(30_000);
    expect(T.matchWindowMs).toBe(120_000);
    expect(T.staleDispatchThresholdMs).toBe(T.responseTimeoutMs + 30_000);
    expect([T.leaseTtlMs, T.leaseRenewMs]).toEqual([90_000, 30_000]);
    expect([T.outboxPollMs, T.outboxBatchSize, T.sweepIntervalMs]).toEqual([1000, 50, 15_000]);
  });
  it('resolveTtlSeconds defaults and validates the range', () => {
    expect(resolveTtlSeconds()).toBe(120);
    expect(resolveTtlSeconds(30)).toBe(30);
    expect(resolveTtlSeconds(900)).toBe(900);
    for (const bad of [29, 901, 0, -1, 60.5, Number.NaN]) expect(() => resolveTtlSeconds(bad)).toThrow(RangeError);
  });
});
