import { ReconcileResultSchema } from '@csms/contracts';
import type { Logger } from '@csms/observability';
import type { ControlClient } from './control-client.js';
import { LoopRunner } from './loop.js';

/**
 * Asks Control to run its incident detectors on a fixed interval (ADR 0010 D8, D9). The detectors only read facts and write
 * incidents, and an incident is one row per (type, subject), so several Coordinator replicas can run this at once. Within one
 * process runs never overlap (LoopRunner is sequential). Control logs each incident that opened or resolved; this only logs a
 * failure, through the loop.
 */
export class ReconcileRunner {
  private readonly runner: LoopRunner;
  constructor(
    private readonly control: Pick<ControlClient, 'reconcile'>,
    logger: Logger,
    intervalMs: number,
  ) {
    this.runner = new LoopRunner('reconcile', () => this.runOnce(), intervalMs, logger);
  }
  async runOnce(): Promise<void> {
    ReconcileResultSchema.parse(await this.control.reconcile());
  }
  start(): void {
    this.runner.start();
  }
  stop(): Promise<void> {
    return this.runner.stop();
  }
}
