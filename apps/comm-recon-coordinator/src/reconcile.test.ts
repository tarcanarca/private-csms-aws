import { createLogger } from '@csms/observability';
import { describe, expect, it, vi } from 'vitest';
import { ReconcileRunner } from './reconcile.js';

const logger = createLogger('test', 'silent');
const empty = { StationOffline: { detected: 0, opened: 0, resolved: 0 } };

describe('ReconcileRunner', () => {
  it('calls Control on an interval and never overlaps runs', async () => {
    let active = 0;
    let max = 0;
    let calls = 0;
    const runner = new ReconcileRunner(
      {
        reconcile: async () => {
          calls++;
          active++;
          max = Math.max(max, active);
          await new Promise((r) => setTimeout(r, 30));
          active--;
          return empty;
        },
      },
      logger,
      5,
    );
    runner.start();
    await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(3));
    await runner.stop();
    expect(max).toBe(1);
  });

  it('keeps running after Control fails', async () => {
    let calls = 0;
    const runner = new ReconcileRunner(
      { reconcile: async () => { calls++; if (calls === 1) throw new Error('control answered 503'); return empty; } },
      logger,
      5,
    );
    runner.start();
    await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(3));
    await runner.stop();
  });

  it('refuses an answer that is not a reconcile result, so a wrong endpoint is not mistaken for success', async () => {
    const runner = new ReconcileRunner({ reconcile: async () => ({ ok: true }) as never }, logger, 1_000);
    await expect(runner.runOnce()).rejects.toThrow();
  });
});
