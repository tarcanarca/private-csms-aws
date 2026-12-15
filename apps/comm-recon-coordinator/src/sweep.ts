import { SweepResultSchema, type SweepResult } from '@csms/contracts';
import { createCounter, type Logger } from '@csms/observability';
import type { ControlClient } from './control-client.js';
import { LoopRunner } from './loop.js';
/** category: expired | indeterminate | failed | reservations_expired. What each run moved, summed over runs. */
const sweepMoved = createCounter('csms.sweep.moved', 'Commands and reservations the sweep moved');

/**
 * Calls Control's command sweep on a fixed interval. The sweep is made of idempotent conditional updates, so
 * several Coordinator replicas can run it at once. Within one process runs never overlap (LoopRunner is sequential).
 */
export class SweepRunner {
  private readonly runner: LoopRunner;
  constructor(
    private readonly control: Pick<ControlClient, 'sweep'>,
    private readonly logger: Logger,
    intervalMs: number,
  ) {
    this.runner = new LoopRunner('sweep', () => this.runOnce(), intervalMs, logger);
  }
  async runOnce(): Promise<void> {
    const result: SweepResult = SweepResultSchema.parse(await this.control.sweep());
    for (const [category, n] of [
      ['expired', result.expired],
      ['indeterminate', result.indeterminate],
      ['failed', result.failed],
      ['reservations_expired', result.reservationsExpired ?? 0],
    ] as const) {
      if (n > 0) sweepMoved.add(n, { category });
    }
    if (result.expired + result.indeterminate + result.failed + (result.reservationsExpired ?? 0) > 0) this.logger.info({ ...result }, 'sweep moved commands or reservations');
  }
  start(): void {
    this.runner.start();
  }
  stop(): Promise<void> {
    return this.runner.stop();
  }
}
