import { traceWakeupFields, type HandleResult, type MessageMeta, type Lease, type WakeupMessage } from '@csms/messaging';
import { SpanKind, withSpan, type Logger } from '@csms/observability';
import type { ControlClient } from './control-client.js';
import { CommandWorkMessageSchema } from './outbox-publisher.js';
const NO_LISTENER_WARN_MS = 60_000;
export interface LeaseReader {
  read(stationId: string): Promise<Lease | null>;
}
export interface WakeupSender {
  publish(gatewayInstanceId: string, message: WakeupMessage): Promise<number>;
}
export interface JobHandlerDeps {
  control: Pick<ControlClient, 'getCommand'>;
  leases: LeaseReader;
  wakeups: WakeupSender;
  logger: Logger;
  /** Clock, for tests. */
  now?: () => number;
}
/**
 * One command-work job: make sure the gateway that owns the station knows about a Queued command.
 *
 * - invalid body                 -> reject (DLQ after maxReceiveCount receives)
 * - Control 404 / not Queued     -> ack: nothing left to deliver
 * - no lease                     -> ack: the station is offline; the gateway lists Queued commands after connect (ADR 0008)
 * - lease                        -> wakeup to that gateway, then `retry`: the job reappears after the consumer's backoff
 *                                   and is acked once the command has left Queued
 * - Redis or Control failure     -> retry
 *
 * The queue's redrive policy (maxReceiveCount, 5) drops a job that is still Queued after that many receives. That is
 * acceptable: the TTL sweep expires a command nobody claimed, and a reconnect re-queries Queued commands anyway.
 */
export function createJobHandler(deps: JobHandlerDeps) {
  const { control, leases, wakeups, logger } = deps;
  const now = deps.now ?? Date.now;
  /** commandId -> last time the no-listener warning was logged (bounded; a job is received at most maxReceiveCount times). */
  const lastNoListenerWarn = new Map<string, number>();
  return async (body: string, meta: MessageMeta): Promise<HandleResult> => {
    let job;
    try {
      job = CommandWorkMessageSchema.parse(JSON.parse(body));
    } catch {
      logger.error(meta, 'invalid command job; rejected (DLQ after maxReceiveCount receives)');
      return 'reject';
    }
    let command;
    try {
      command = await control.getCommand(job.commandId);
    } catch (err) {
      logger.warn({ ...meta, commandId: job.commandId, err: (err as Error).message }, 'control unavailable; will retry');
      return 'retry';
    }
    if (!command) return 'ack';
    if (command.state !== 'Queued') return 'ack';
    let lease: Lease | null;
    try {
      lease = await leases.read(command.stationId);
    } catch (err) {
      logger.warn({ ...meta, commandId: job.commandId, err: (err as Error).message }, 'redis unavailable; will retry');
      return 'retry';
    }
    if (!lease) return 'ack';
    try {
      // The wakeup carries the trace, so the gateway's claim and send join the request's trace (ADR 0010).
      const receivers = await withSpan(
        'command.wakeup publish',
        { kind: SpanKind.PRODUCER, attributes: { 'csms.station_id': command.stationId, 'csms.command_id': command.id } },
        () => wakeups.publish(lease.gatewayInstanceId, { stationId: command.stationId, commandId: command.id, ...traceWakeupFields() }),
      );
      if (receivers === 0) {
        // The lease names a gateway whose wakeup channel has no subscriber: the wakeup went nowhere. Still retry.
        const t = now();
        const last = lastNoListenerWarn.get(command.id);
        if (last === undefined || t - last >= NO_LISTENER_WARN_MS) {
          if (lastNoListenerWarn.size >= 1_000) lastNoListenerWarn.delete(lastNoListenerWarn.keys().next().value as string);
          lastNoListenerWarn.set(command.id, t);
          logger.warn(
            { ...meta, commandId: command.id, stationId: command.stationId },
            'wakeup reached no gateway listener (gateway subscribed channel empty); will retry',
          );
        }
      }
    } catch (err) {
      logger.warn({ ...meta, commandId: job.commandId, err: (err as Error).message }, 'wakeup publish failed; will retry');
      return 'retry';
    }
    return 'retry';
  };
}
