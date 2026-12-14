import { createLogger } from '@csms/observability';
import { startTestMetrics } from '@csms/observability/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SweepRunner } from './sweep.js';

const h = { m: undefined as ReturnType<typeof startTestMetrics> | undefined };
beforeAll(() => void (h.m = startTestMetrics()));
afterAll(async () => h.m?.stop());
beforeEach(async () => h.m!.reset());

describe('csms.sweep.moved', () => {
  it('counts what each run moved per category, adding up over runs, and nothing for zero', async () => {
    let r: { expired: number; indeterminate: number; failed: number; reservationsExpired?: number } = { expired: 2, indeterminate: 1, failed: 0, reservationsExpired: 4 };
    const s = new SweepRunner({ sweep: async () => r }, createLogger('test', 'silent'), 1_000);
    await s.runOnce();
    r = { expired: 1, indeterminate: 0, failed: 3 };
    await s.runOnce();
    const total = (category: string) => h.m!.total('csms.sweep.moved', { category });
    expect(await total('expired')).toBe(3);
    expect(await total('indeterminate')).toBe(1);
    expect(await total('failed')).toBe(3);
    expect(await total('reservations_expired')).toBe(4);
  });
});
