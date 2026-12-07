import type { Redis } from 'ioredis';
import type { Logger } from '@csms/observability';
import { z } from 'zod';
import { throttledWarn } from './redis-client.js';

/** Wakeups are hints (ADR 0008): the queued-command listing after connect recovers any that are lost. */
export function wakeupChannel(gatewayInstanceId: string): string {
  return `csms:gw:${gatewayInstanceId}`;
}

export const WakeupMessageSchema = z.object({
  stationId: z.string().regex(/^[A-Za-z0-9._:-]{1,48}$/),
  commandId: z.string().min(1).max(64),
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

export type WakeupHandler = (stationId: string, commandId: string) => Promise<unknown>;

/** Subscribes this gateway's channel on its own (dedicated) Redis connection. */
export class WakeupSubscriber {
  private stopped = false;
  private retry: NodeJS.Timeout | undefined;
  private readonly warn;
  constructor(
    private readonly subscriber: Redis,
    private readonly gatewayInstanceId: string,
    private readonly handler: WakeupHandler,
    private readonly logger: Logger,
    private readonly retryMs = 1_000,
  ) {
    this.warn = throttledWarn(logger);
  }
  /** Never rejects. While Redis is down it keeps retrying in the background; ioredis resubscribes after a reconnect. */
  async start(): Promise<void> {
    this.subscriber.on('message', (channel: string, raw: string) => {
      if (channel === wakeupChannel(this.gatewayInstanceId)) this.onMessage(raw);
    });
    await this.subscribe();
  }
  private async subscribe(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.subscriber.subscribe(wakeupChannel(this.gatewayInstanceId));
    } catch (err) {
      this.warn('wakeup-subscribe', { err: (err as Error).message }, 'wakeup subscribe failed, retrying');
      if (this.stopped) return;
      this.retry = setTimeout(() => void this.subscribe(), this.retryMs);
      this.retry.unref();
    }
  }
  private onMessage(raw: string): void {
    let parsed: WakeupMessage;
    try {
      parsed = WakeupMessageSchema.parse(JSON.parse(raw));
    } catch {
      this.logger.warn('ignoring malformed wakeup'); // never log the payload
      return;
    }
    this.handler(parsed.stationId, parsed.commandId).catch((err: unknown) =>
      this.logger.error({ stationId: parsed.stationId, commandId: parsed.commandId, err: (err as Error).message }, 'wakeup delivery failed'),
    );
  }
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.retry);
    try {
      await this.subscriber.unsubscribe(wakeupChannel(this.gatewayInstanceId));
    } catch {
      // Redis down: the connection is closed next, which drops the subscription.
    }
  }
}
