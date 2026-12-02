import type { Logger } from '@csms/observability';
import type { ConnectivityPort } from './control-client.js';

export interface ConnectivityReporterOptions {
  /** Minimum gap between 'heartbeat' reports for one connection. */
  throttleMs: number;
  clock?: () => Date;
}

/**
 * Reports connect / sign-of-life / disconnect to Control so connectivity survives gateway restarts.
 * Strictly best-effort: every method resolves, never throws, and callers must not await it on the
 * OCPP reply path. A failed report is dropped; the next one or the next heartbeat supersedes it.
 */
export class ConnectivityReporter {
  private readonly lastSentAt = new Map<string, number>();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly tail = new Map<string, Promise<void>>();
  private readonly clock: () => Date;

  constructor(
    private readonly port: ConnectivityPort,
    private readonly logger: Logger,
    private readonly opts: ConnectivityReporterOptions,
  ) {
    this.clock = opts.clock ?? (() => new Date());
  }

  connected(stationId: string, connectionId: string): Promise<void> {
    this.lastSentAt.set(connectionId, this.clock().getTime());
    return this.send(stationId, connectionId, 'connected');
  }

  /** Any inbound frame proves the station is alive. Sent at most once per throttle window per connection. */
  seen(stationId: string, connectionId: string): Promise<void> {
    const now = this.clock().getTime();
    const last = this.lastSentAt.get(connectionId);
    if (last !== undefined && now - last < this.opts.throttleMs) return Promise.resolve();
    // Set before sending: a down Control must not be hit by every inbound frame.
    this.lastSentAt.set(connectionId, now);
    return this.send(stationId, connectionId, 'heartbeat');
  }

  disconnected(stationId: string, connectionId: string): Promise<void> {
    this.lastSentAt.delete(connectionId);
    return this.send(stationId, connectionId, 'disconnected');
  }

  /** Wait for reports already started (used on drain so disconnects are not lost at shutdown). */
  async flush(): Promise<void> {
    await Promise.all([...this.inFlight]);
  }

  private send(
    stationId: string,
    connectionId: string,
    event: 'connected' | 'heartbeat' | 'disconnected',
  ): Promise<void> {
    // Reports for one connection are sent in order, so a disconnect cannot overtake its connect.
    const previous = this.tail.get(connectionId) ?? Promise.resolve();
    const p: Promise<void> = previous.then(() => this.deliver(stationId, connectionId, event));
    this.tail.set(connectionId, p);
    this.inFlight.add(p);
    void p.finally(() => {
      this.inFlight.delete(p);
      if (this.tail.get(connectionId) === p) this.tail.delete(connectionId);
    });
    return p;
  }

  private async deliver(
    stationId: string,
    connectionId: string,
    event: 'connected' | 'heartbeat' | 'disconnected',
  ): Promise<void> {
    try {
      await this.port.reportConnectivity(stationId, { event, connectionId, at: this.clock().toISOString() });
    } catch (err) {
      this.logger.warn({ stationId, connectionId, event, err: (err as Error).message }, 'connectivity report dropped');
    }
  }
}
