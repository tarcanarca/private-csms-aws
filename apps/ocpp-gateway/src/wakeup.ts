import type { Redis } from 'ioredis';
import { SpanKind, extractContext, withSpan, type Logger } from '@csms/observability';
import { WakeupMessageSchema, wakeupChannel, type WakeupMessage } from '@csms/messaging';
import { throttledWarn } from './redis-client.js';

// Channel name, message schema and publisher live in @csms/messaging (shared with the Coordinator). Re-exported here.
export { WakeupPublisher, WakeupMessageSchema, wakeupChannel, type WakeupMessage } from '@csms/messaging';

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
    // A wakeup is a hint from the Coordinator's job span: delivery continues that trace (ADR 0010).
    const parent = extractContext({ ...(parsed.traceparent && { traceparent: parsed.traceparent }), ...(parsed.correlationId && { 'x-correlation-id': parsed.correlationId }) });
    withSpan(
      'command.wakeup',
      { kind: SpanKind.CONSUMER, parent, attributes: { 'csms.station_id': parsed.stationId, 'csms.command_id': parsed.commandId } },
      () => this.handler(parsed.stationId, parsed.commandId),
    ).catch((err: unknown) =>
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
