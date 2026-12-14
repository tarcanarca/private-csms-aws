import type { OperationsSummaryView } from '@csms/contracts';
import { createObservableGauge, type Logger } from '@csms/observability';
import type { ControlClient } from './control-client.js';
import { LoopRunner } from './loop.js';

/**
 * The single emitter of the P0 gauges (ADR 0010 D5). It reads Control's operational summary on an interval and reports the
 * latest numbers when the SDK collects. Several Control replicas, or several Coordinator replicas, give the same figures
 * from one database; the CloudWatch alarms use the maximum, so a second Coordinator does not double count.
 *
 * A summary that could not be refreshed is not repeated forever: after `maxAgeMs` the gauges stop reporting, and the alarm on
 * missing data (task 9) fires, instead of a stale zero looking healthy.
 */
export class SummaryGauges {
  private readonly runner: LoopRunner;
  private latest: { summary: OperationsSummaryView; at: number } | undefined;

  constructor(
    private readonly control: Pick<ControlClient, 'summary'>,
    private readonly logger: Logger,
    intervalMs: number,
    private readonly maxAgeMs = intervalMs * 3,
    private readonly now: () => number = Date.now,
  ) {
    this.runner = new LoopRunner('summary', () => this.refresh(), intervalMs, logger);
  }

  async refresh(): Promise<void> {
    this.latest = { summary: await this.control.summary(), at: this.now() };
  }

  /** The summary if it is fresh enough to report. */
  current(): OperationsSummaryView | undefined {
    return this.latest && this.now() - this.latest.at <= this.maxAgeMs ? this.latest.summary : undefined;
  }

  /** Registers the gauges. Call once at startup, after telemetry started. */
  register(): void {
    const one = (name: string, description: string, pick: (s: OperationsSummaryView) => number | null, unit = '1') =>
      createObservableGauge(
        name,
        description,
        () => {
          const s = this.current();
          const v = s ? pick(s) : null;
          return v === null ? [] : [{ value: v }];
        },
        unit,
      );
    one('csms.stations.offline', 'Accepted stations that were seen before and are not online now', (s) => s.stations.offline);
    one('csms.sessions.incomplete', '2.0.1 sessions with a stored Ended behind a missing seqNo', (s) => s.sessions.incomplete);
    one('csms.reservations.pending_unsynced', 'Reservations the charger has not confirmed or cancelled yet', (s) => s.reservations.pendingUnsynced);
    one('csms.outbox.unpublished', 'CommandRequested outbox rows not yet published', (s) => s.outbox.unpublished);
    // No unpublished row means no age; report 0 so an alarm on this metric does not see missing data on a healthy system.
    one('csms.outbox.oldest_age', 'Age of the oldest unpublished CommandRequested row', (s) => s.outbox.oldestAgeSeconds ?? 0, 's');
    createObservableGauge('csms.incidents.open', 'Open operational incidents', () => {
      const s = this.current();
      return (s?.incidentsOpen ?? []).map((i) => ({ value: i.count, labels: { type: i.type, severity: i.severity } }));
    });
  }

  start(): void {
    this.runner.start();
  }
  stop(): Promise<void> {
    return this.runner.stop();
  }
}
