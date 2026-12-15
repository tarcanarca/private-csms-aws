import { monitorEventLoopDelay } from 'node:perf_hooks';
import { createCounter, createHistogram, createObservableGauge } from '@csms/observability';

/**
 * Gateway instruments (docs/OBSERVABILITY.md section 3, ADR 0010). Labels come from a fixed set; a station ID is never one.
 */
export const callTotal = createCounter('csms.ocpp.call.total', 'Station-initiated OCPP CALLs answered, by result');
export const callDuration = createHistogram('csms.ocpp.call.duration', 'Time from a CALL arriving to its reply being ready', 'ms', [
  5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000,
]);
/** outcome: connected | disconnected | rejected. reason says why (see GatewayServer). */
export const connectionsTotal = createCounter('csms.gateway.connections.total', 'WebSocket connections by outcome');
export const leaseRenewFailures = createCounter('csms.redis.lease.renew_failures', 'Lease register or renew calls that failed');
export const leaseConflicts = createCounter('csms.redis.lease.conflicts', 'Leases found superseded by a newer connection');

let registered = false;
/**
 * Gauges read at collection time: open sockets and event-loop lag (p99 of the last interval, in ms). Call once per process.
 * They are autoscaling inputs (architecture section 9).
 */
export function registerGatewayGauges(socketCount: () => number): void {
  if (registered) return;
  registered = true;
  createObservableGauge('csms.gateway.sockets.active', 'Open station WebSocket connections on this task', () => [{ value: socketCount() }]);
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  createObservableGauge(
    'csms.gateway.event_loop_lag',
    'p99 event-loop delay since the last collection',
    () => {
      const p99 = loop.percentile(99) / 1e6;
      loop.reset();
      return [{ value: Number.isFinite(p99) ? p99 : 0 }];
    },
    'ms',
  );
}
