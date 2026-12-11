import { createLogger } from '@csms/observability';
import { describe, expect, it } from 'vitest';
import { SweepRunner } from './sweep.js';
import { LoopRunner } from './loop.js';

const logger = createLogger('test', 'silent');
describe('SweepRunner', () => {
  it('logs counts only when non-zero', async () => {
    const infos: unknown[] = [];
    const l = { ...logger, info: (o: unknown) => infos.push(o) } as never;
    let r = { expired: 0, indeterminate: 0, failed: 0 };
    const s = new SweepRunner({ sweep: async () => r }, l, 1000);
    await s.runOnce();
    r = { expired: 2, indeterminate: 0, failed: 1 };
    await s.runOnce();
    expect(infos).toEqual([{ expired: 2, indeterminate: 0, failed: 1 }]);
  });
  it('also logs when only reservations expired, and accepts an older Control that does not report them (ADR 0009 D11)', async () => {
    const infos: unknown[] = [];
    const l = { ...logger, info: (o: unknown) => infos.push(o) } as never;
    let r: { expired: number; indeterminate: number; failed: number; reservationsExpired?: number } = { expired: 0, indeterminate: 0, failed: 0, reservationsExpired: 3 };
    const s = new SweepRunner({ sweep: async () => r }, l, 1000);
    await s.runOnce();
    r = { expired: 0, indeterminate: 0, failed: 0 };
    await s.runOnce();
    expect(infos).toEqual([{ expired: 0, indeterminate: 0, failed: 0, reservationsExpired: 3 }]);
  });
  it('does not overlap runs, and retries after a failure', async () => {
    let active = 0;
    let maxActive = 0;
    let calls = 0;
    const s = new SweepRunner(
      {
        sweep: async () => {
          calls++;
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 30)); // longer than the interval
          active--;
          if (calls === 1) throw new Error('control down');
          return { expired: 0, indeterminate: 0, failed: 0 };
        },
      },
      logger,
      5,
    );
    s.start();
    await new Promise((r) => setTimeout(r, 150));
    await s.stop();
    expect(maxActive).toBe(1);
    expect(calls).toBeGreaterThanOrEqual(2);
  });
});
describe('LoopRunner.stop', () => {
  it('waits for the tick in flight and schedules no more', async () => {
    let finished = false;
    let ticks = 0;
    const r = new LoopRunner(
      't',
      async () => {
        ticks++;
        await new Promise((x) => setTimeout(x, 40));
        finished = true;
      },
      5,
      logger,
    );
    r.start();
    await new Promise((x) => setTimeout(x, 10));
    await r.stop();
    expect(finished).toBe(true);
    await new Promise((x) => setTimeout(x, 30));
    expect(ticks).toBe(1);
  });
});
