import type { ConnectivityResult } from '@csms/contracts';
import type { Logger } from '@csms/observability';
import type { ConnectivityPort } from './control-client.js';

export interface ConnectivityReporterOptions {
  /** Minimum gap between 'heartbeat' reports for one connection. */
  throttleMs: number;
  clock?: () => Date;
  /**
   * Pauses between retries of a failed 'connected' report. The epoch in its answer is needed for command delivery
   * (ADR 0008), so it is retried; default 200 ms, 1 s, 3 s. Other events are never retried.
   */
  connectRetryDelaysMs?: readonly number[];
}

/**
 * Reports connect / sign-of-life / disconnect to Control so connectivity survives gateway restarts.
 * Strictly best-effort: every method resolves, never throws, and callers must not await it on the
 * OCPP reply path. A failed report is dropped; the next one or the next heartbeat supersedes it.
 * Only `connected` hands Control's answer back (epoch, superseded) and retries.
 */
export class ConnectivityReporter {
  private readonly lastSentAt = new Map<string, number>();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly tail = new Map<string, Promise<ConnectivityResult | null>>();
  private readonly clock: () => Date;
  private readonly retryDelays: readonly number[];
  /** Connections that already closed: their pending 'connected' retries stop. */
  private readonly closed = new Set<string>();

  constructor(
    private readonly port: ConnectivityPort,
    private readonly logger: Logger,
    private readonly opts: ConnectivityReporterOptions,
  ) {
    this.clock = opts.clock ?? (() => new Date());
    this.retryDelays = opts.connectRetryDelaysMs ?? [200, 1_000, 3_000];
  }

  /** Resolves with Control's answer, or null when no answer was obtained (after the retries). Never rejects. */
  connected(stationId: string, connectionId: string): Promise<ConnectivityResult | null> {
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
    return this.send(stationId, connectionId, 'heartbeat').then(() => undefined);
  }

  disconnected(stationId: string, connectionId: string): Promise<void> {
    this.lastSentAt.delete(connectionId);
    this.closed.add(connectionId);
    return this.send(stationId, connectionId, 'disconnected').then(() => undefined);
  }

  /** Wait for reports already started (used on drain so disconnects are not lost at shutdown). */
  async flush(): Promise<void> {
    await Promise.all([...this.inFlight]);
  }

  private send(
    stationId: string,
    connectionId: string,
    event: 'connected' | 'heartbeat' | 'disconnected',
  ): Promise<ConnectivityResult | null> {
    // Reports for one connection are sent in order, so a disconnect cannot overtake its connect.
    const previous = this.tail.get(connectionId) ?? Promise.resolve();
    const p: Promise<ConnectivityResult | null> = previous.then(() => this.deliver(stationId, connectionId, event));
    this.tail.set(connectionId, p);
    const tracked = p.then(() => undefined);
    this.inFlight.add(tracked);
    void p.finally(() => {
      this.inFlight.delete(tracked);
      if (event === 'disconnected') this.closed.delete(connectionId);
      if (this.tail.get(connectionId) === p) this.tail.delete(connectionId);
    });
    return p;
  }

  private async deliver(
    stationId: string,
    connectionId: string,
    event: 'connected' | 'heartbeat' | 'disconnected',
  ): Promise<ConnectivityResult | null> {
    const retries = event === 'connected' ? this.retryDelays : [];
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.port.reportConnectivity(stationId, { event, connectionId, at: this.clock().toISOString() });
      } catch (err) {
        const delay = retries[attempt];
        if (delay === undefined || this.closed.has(connectionId)) {
          this.logger.warn({ stationId, connectionId, event, err: (err as Error).message }, 'connectivity report dropped');
          return null;
        }
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (this.closed.has(connectionId)) return null;
      }
    }
  }
}
