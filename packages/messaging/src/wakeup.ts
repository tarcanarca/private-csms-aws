import type { Redis } from 'ioredis';
import { z } from 'zod';
/** Wakeups are hints (ADR 0008): the queued-command listing after connect recovers any that are lost. */
export function wakeupChannel(gatewayInstanceId: string): string {
  return `csms:gw:${gatewayInstanceId}`;
}
export const WakeupMessageSchema = z.object({
  stationId: z.string().regex(/^[A-Za-z0-9._:-]{1,48}$/),
  commandId: z.string().min(1).max(64),
  /** Trace context of the Coordinator's job span (ADR 0010). Optional: a hint from an older release has none. */
  traceparent: z.string().max(64).optional(),
  correlationId: z.string().max(128).optional(),
});
export type WakeupMessage = z.infer<typeof WakeupMessageSchema>;
/** For the Coordinator. Rejects when Redis is unreachable; the Coordinator retries until the command leaves Queued. */
export class WakeupPublisher {
  constructor(private readonly redis: Redis) {}
  /** Number of gateways that received it (0: that gateway is not subscribed). */
  publish(gatewayInstanceId: string, message: WakeupMessage): Promise<number> {
    return this.redis.publish(wakeupChannel(gatewayInstanceId), JSON.stringify(message));
  }
}
