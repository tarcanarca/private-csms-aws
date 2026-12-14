import { createLogger } from '@csms/observability';
import { startTestMetrics } from '@csms/observability/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { LoopRunner, loopLastSuccess, registerLoopMetrics } from './loop.js';

const logger = createLogger('test', 'silent');
const h = { m: undefined as ReturnType<typeof startTestMetrics> | undefined };
beforeAll(() => {
  h.m = startTestMetrics();
  registerLoopMetrics();
});
afterAll(async () => h.m?.stop());

describe('loop heartbeat (csms.loop.last_success_timestamp)', () => {
  it('moves forward after each successful tick and is reported per loop', async () => {
    let ticks = 0;
    const loop = new LoopRunner('heartbeat-ok', async () => void ticks++, 10, logger);
    loop.start();
    const first = loopLastSuccess('heartbeat-ok')!;
    await vi.waitFor(() => expect(ticks).toBeGreaterThan(2));
    await loop.stop();
    expect(loopLastSuccess('heartbeat-ok')!).toBeGreaterThan(first);
    const point = (await h.m!.read('csms.loop.last_success_timestamp')).find((p) => p.labels['loop'] === 'heartbeat-ok');
    expect(point?.value).toBeGreaterThan(1_700_000_000);
  });

  it('a loop that keeps failing stops advancing, which is what the alarm sees', async () => {
    let fail = false;
    let ticks = 0;
    const loop = new LoopRunner('heartbeat-fail', async () => { ticks++; if (fail) throw new Error('boom'); }, 10, logger);
    loop.start();
    await vi.waitFor(() => expect(ticks).toBeGreaterThan(1));
    fail = true;
    const before = ticks;
    await vi.waitFor(() => expect(ticks).toBeGreaterThan(before + 2));
    const frozen = loopLastSuccess('heartbeat-fail')!;
    await new Promise((r) => setTimeout(r, 60));
    await loop.stop();
    expect(loopLastSuccess('heartbeat-fail')).toBe(frozen);
  });

  it('a loop whose first tick never finishes still has an entry, so its age grows', async () => {
    const loop = new LoopRunner('heartbeat-stuck', () => new Promise<void>(() => undefined), 10, logger);
    loop.start();
    expect(loopLastSuccess('heartbeat-stuck')).toBeGreaterThan(0);
    // stop() would wait for the stuck tick forever; the runner is dropped with the test process.
  });
});
