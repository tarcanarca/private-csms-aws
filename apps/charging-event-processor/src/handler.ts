import { InboundEventEnvelopeSchema, InboundEventResultSchema, type InboundEventOutcome } from '@csms/contracts';
import type { HandleResult, MessageMeta } from '@csms/messaging';
import { createCounter, createHistogram, routeSpanName, tracedFetch, type Logger } from '@csms/observability';

/** What Control answered. `outcome` is Control's own word for a 2xx (applied, duplicate, ...); absent when the body was unreadable. */
export type PostResult = number | { status: number; outcome?: InboundEventOutcome };

export interface ControlEventsClient {
  /** Returns the HTTP status (or the status with Control's outcome), or throws on a network error or timeout. */
  postEvent(body: unknown): Promise<PostResult>;
}

/** The queue delay SLI: how long a message waited between the gateway receiving the CALL and a processing attempt starting. */
const messageAge = createHistogram('csms.inbound.message.age', 'Age of an inbound message when processing starts', 's', [
  0.1, 0.5, 1, 2, 5, 10, 30, 60, 300, 900, 3_600,
]);
/** outcome: Control's outcome for an accepted event, `retry` (not processed, will be received again) or `poison` (refused for good). */
const outcomes = createCounter('csms.inbound.outcome', 'Inbound message processing attempts by outcome');

export class HttpControlEventsClient implements ControlEventsClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly timeoutMs: number,
  ) {}

  async postEvent(body: unknown): Promise<PostResult> {
    const res = await tracedFetch(routeSpanName('POST', '/internal/ocpp/events'), new URL('/internal/ocpp/events', this.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (res.status >= 200 && res.status < 300) {
      // The body only labels a metric: an unreadable one must not turn a processed event into a retry.
      const parsed = InboundEventResultSchema.safeParse(await res.json().catch(() => undefined));
      return { status: res.status, ...(parsed.success && { outcome: parsed.data.outcome }) };
    }
    await res.body?.cancel();
    return res.status;
  }
}

/**
 * Maps one queue message to Control and decides its fate.
 * - 200: processed or duplicate -> delete.
 * - 409 (unknown transaction), 5xx, 401/403/429, network error, timeout -> retry with backoff.
 * - 400 / 422 (invalid or conflicting) and unparseable envelopes -> reject: backed off like a retry and
 *   moved to the DLQ by the queue's redrive policy after maxReceiveCount receives.
 */
export function createEventHandler(control: ControlEventsClient, logger: Logger) {
  return async (body: string, meta: MessageMeta): Promise<HandleResult> => {
    let envelope: ReturnType<typeof InboundEventEnvelopeSchema.parse>;
    try {
      envelope = InboundEventEnvelopeSchema.parse(JSON.parse(body));
    } catch {
      outcomes.add(1, { outcome: 'poison' });
      logger.error({ event: 'inbound.rejected', reason: 'invalid_envelope', ...meta }, 'invalid envelope; rejected (DLQ after maxReceiveCount receives)');
      return 'reject';
    }
    const ageSeconds = (Date.now() - Date.parse(envelope.receivedAt)) / 1000;
    if (Number.isFinite(ageSeconds)) messageAge.record(Math.max(0, ageSeconds), { queue: 'inbound' });
    let result: PostResult;
    try {
      result = await control.postEvent(envelope);
    } catch (err) {
      outcomes.add(1, { outcome: 'retry' });
      logger.warn({ ...meta, err: (err as Error).message }, 'control unreachable; will retry');
      return 'retry';
    }
    const status = typeof result === 'number' ? result : result.status;
    if (status >= 200 && status < 300) {
      outcomes.add(1, { outcome: (typeof result === 'object' && result.outcome) || 'applied' });
      return 'ack';
    }
    if (status === 400 || status === 422) {
      outcomes.add(1, { outcome: 'poison' });
      logger.error({ event: 'inbound.rejected', reason: 'refused_by_control', ...meta, status }, 'event refused by control; rejected (DLQ after maxReceiveCount receives)');
      return 'reject';
    }
    outcomes.add(1, { outcome: 'retry' });
    logger.warn({ ...meta, status }, 'event not processed; will retry');
    return 'retry';
  };
}
