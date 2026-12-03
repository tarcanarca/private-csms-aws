import { describe, expect, it } from 'vitest';
import { retryVisibilitySeconds } from './consumer.js';

describe('retryVisibilitySeconds', () => {
  it('doubles per receive from the base and caps at the max', () => {
    expect([1, 2, 3, 4, 5].map((n) => retryVisibilitySeconds(n, 2, 20))).toEqual([2, 4, 8, 16, 20]);
  });
  it('treats a missing or zero receive count as the first receive', () => {
    expect(retryVisibilitySeconds(0, 2, 20)).toBe(2);
  });
  it('does not overflow for large receive counts', () => {
    expect(retryVisibilitySeconds(10_000, 2, 300)).toBe(300);
  });
});
