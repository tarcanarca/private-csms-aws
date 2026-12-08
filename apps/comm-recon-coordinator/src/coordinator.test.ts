import { createLogger } from '@csms/observability';
import { describe, expect, it } from 'vitest';
import { Coordinator, type Stoppable } from './coordinator.js';
import { HealthServer } from './health.js';
import { LoopRunner } from './loop.js';

const logger = createLogger('test', 'silent');
describe('isolated loops', () => {
  it('a failing loop does not stop the others', async () => {
    let good = 0;
    const bad = new LoopRunner('bad', async () => { throw new Error('boom'); }, 5, logger);
    const ok = new LoopRunner('ok', async () => { good++; }, 5, logger);
    bad.start();
    ok.start();
    await new Promise((r) => setTimeout(r, 60));
    await Promise.all([bad.stop(), ok.stop()]);
    expect(good).toBeGreaterThan(3);
  });
});
describe('Coordinator drain', () => {
  it('flips readiness, waits for in-flight work, then closes resources in order', async () => {
    const events: string[] = [];
    let release!: () => void;
    const slow: Stoppable = {
      start: () => events.push('start-slow'),
      stop: () => new Promise<void>((r) => { release = () => { events.push('slow-done'); r(); }; }),
    };
    const failing: Stoppable = { start: () => undefined, stop: async () => { throw new Error('x'); } };
    const health = new HealthServer();
    const c = new Coordinator(
      [{ name: 'slow', loop: slow }, { name: 'failing', loop: failing }],
      health,
      [async () => { events.push('close'); }],
      logger,
    );
    c.start();
    expect(health.handle('/readyz')).toBe(200);
    const stopping = c.stop();
    expect(health.handle('/readyz')).toBe(503);
    expect(health.handle('/healthz')).toBe(200);
    await new Promise((r) => setTimeout(r, 10));
    expect(events).not.toContain('close');
    release();
    await stopping;
    expect(events).toEqual(['start-slow', 'slow-done', 'close']);
  });
  it('readyz is 503 before start', () => {
    expect(new HealthServer().handle('/readyz')).toBe(503);
    expect(new HealthServer().handle('/other')).toBe(404);
  });
});
