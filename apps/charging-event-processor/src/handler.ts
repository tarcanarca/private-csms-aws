import { InboundEventEnvelopeSchema } from '@csms/contracts';
import type { HandleResult, MessageMeta } from '@csms/messaging';
import { routeSpanName, tracedFetch, type Logger } from '@csms/observability';

export interface ControlEventsClient {
  /** Returns the HTTP status, or throws on a network error or timeout. */
  postEvent(body: unknown): Promise<number>;
}

export class HttpControlEventsClient implements ControlEventsClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly timeoutMs: number,
  ) {}

  async postEvent(body: unknown): Promise<number> {
    const res = await tracedFetch(routeSpanName('POST', '/internal/ocpp/events'), new URL('/internal/ocpp/events', this.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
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
    let envelope: unknown;
    try {
      envelope = InboundEventEnvelopeSchema.parse(JSON.parse(body));
    } catch {
      logger.error(meta, 'invalid envelope; rejected (DLQ after maxReceiveCount receives)');
      return 'reject';
    }
    let status: number;
    try {
      status = await control.postEvent(envelope);
    } catch (err) {
      logger.warn({ ...meta, err: (err as Error).message }, 'control unreachable; will retry');
      return 'retry';
    }
    if (status >= 200 && status < 300) return 'ack';
    if (status === 400 || status === 422) {
      logger.error({ ...meta, status }, 'event refused by control; rejected (DLQ after maxReceiveCount receives)');
      return 'reject';
    }
    logger.warn({ ...meta, status }, 'event not processed; will retry');
    return 'retry';
  };
}
