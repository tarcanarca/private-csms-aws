import type { Logger } from '@csms/observability';
import type { HealthServer } from './health.js';
export interface Stoppable {
  start(): void;
  stop(): Promise<void>;
}
/** Owns the loops. Draining: readiness goes 503, loops stop and finish their work in flight, then resources close. */
export class Coordinator {
  private stopped = false;
  constructor(
    private readonly loops: Array<{ name: string; loop: Stoppable }>,
    private readonly health: Pick<HealthServer, 'ready' | 'draining'>,
    private readonly closers: Array<() => Promise<void>>,
    private readonly logger: Logger,
  ) {}
  start(): void {
    for (const { loop } of this.loops) loop.start();
    this.health.ready = true;
  }
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.health.draining = true;
    await Promise.all(
      this.loops.map(async ({ name, loop }) => {
        try {
          await loop.stop();
        } catch (err) {
          this.logger.error({ loop: name, err: (err as Error).message }, 'loop failed to stop cleanly');
        }
      }),
    );
    for (const close of this.closers) {
      try {
        await close();
      } catch (err) {
        this.logger.warn({ err: (err as Error).message }, 'close failed');
      }
    }
  }
}
