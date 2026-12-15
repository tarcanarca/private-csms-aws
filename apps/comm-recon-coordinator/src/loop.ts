import { createObservableGauge, type Logger } from '@csms/observability';
/** Unix seconds of the last tick that finished without throwing, per loop. A loop that hangs or fails stops updating its entry. */
const lastSuccess = new Map<string, number>();

/**
 * Registers `csms.loop.last_success_timestamp`. Call once at startup, after telemetry started. A silent loop is invisible
 * otherwise: the outbox publisher that stopped looks the same as one with nothing to publish. The alarm compares the value
 * with the current time.
 */
export function registerLoopMetrics(): void {
  createObservableGauge(
    'csms.loop.last_success_timestamp',
    'Unix time of the last successful tick of a Coordinator loop',
    () => [...lastSuccess].map(([loop, value]) => ({ value, labels: { loop } })),
    's',
  );
}

/** For tests. */
export function loopLastSuccess(name: string): number | undefined {
  return lastSuccess.get(name);
}

export interface LoopTickResult {
  /** Run the next tick at once instead of waiting for the interval. */
  again?: boolean;
}
/**
 * Runs `tick` repeatedly, one at a time (a tick never overlaps the previous one), `intervalMs` apart.
 * A thrown error is logged and the next tick runs after the interval: a failing loop never stops itself
 * and, because every loop has its own runner, never affects another loop.
 */
export class LoopRunner {
  private running = false;
  private loop: Promise<void> | undefined;
  private wake: (() => void) | undefined;
  private timer: NodeJS.Timeout | undefined;
  constructor(
    private readonly name: string,
    private readonly tick: () => Promise<LoopTickResult | void>,
    private readonly intervalMs: number,
    private readonly logger: Logger,
  ) {}
  start(): void {
    if (this.running) return;
    this.running = true;
    // The first tick may take a while or never finish; count from the start so a stuck first tick shows as growing age.
    lastSuccess.set(this.name, Date.now() / 1000);
    this.loop = this.run();
  }
  /** Stops scheduling and waits for the tick in flight. */
  async stop(): Promise<void> {
    this.running = false;
    clearTimeout(this.timer);
    this.wake?.();
    await this.loop;
  }
  private async run(): Promise<void> {
    while (this.running) {
      let again = false;
      try {
        again = (await this.tick())?.again === true;
        lastSuccess.set(this.name, Date.now() / 1000);
      } catch (err) {
        this.logger.error({ loop: this.name, err: (err as Error).message }, 'loop tick failed; will retry');
      }
      if (!this.running) break;
      if (again) continue;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
        this.timer = setTimeout(resolve, this.intervalMs);
      });
    }
  }
}
