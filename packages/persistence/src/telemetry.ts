import { createCounter, createHistogram, createObservableGauge } from '@csms/observability';
import type { Pool } from './db.js';

/**
 * Persistence instruments (docs/OBSERVABILITY.md). They show contention before it turns into timeouts: a row lock that waits
 * (rule L1), an optimistic update that lost a race (rule L2), a pool with requests queued behind it.
 */
export const stationLockWait = createHistogram(
  'csms.lock.station.wait',
  'Time `lockStation()` took to return, which includes waiting for the station row lock (L1)',
  'ms',
  [1, 5, 10, 25, 50, 100, 250, 500, 1_000, 5_000],
);

/** type: access | command | reservation. A conflict is an optimistic update that found a newer row version (L2). */
export const optimisticConflicts = createCounter('csms.lock.optimistic.conflicts', 'Optimistic row-version updates that lost a race');

let registered = false;
/** Pool pressure gauges. Call once per process; the second call is ignored. */
export function registerPoolMetrics(pool: Pick<Pool, 'totalCount' | 'idleCount' | 'waitingCount'>): void {
  if (registered) return;
  registered = true;
  createObservableGauge('csms.db.pool.active', 'Connections checked out of the pool', () => [{ value: pool.totalCount - pool.idleCount }]);
  createObservableGauge('csms.db.pool.waiting', 'Requests waiting for a connection', () => [{ value: pool.waitingCount }]);
}

/** A command reached a terminal state (state label: Completed, Rejected, Failed, Expired, Indeterminate, ...). Counted where the row changes. */
export const commandTerminal = createCounter('csms.command.terminal', 'Remote commands that reached a terminal state');
/** From the claim (Dispatched) to the observed completion. The command delivery SLI. */
export const commandDispatchToCompletion = createHistogram(
  'csms.command.dispatch_to_completion',
  'Time from dispatch to observed completion of a remote command',
  's',
  [0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600],
);
