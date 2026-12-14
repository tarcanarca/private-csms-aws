import { PublishUnavailableError } from '@csms/messaging';
import { SpanKind, extractContext, markSpanError, withSpan, type Logger } from '@csms/observability';
import { ControlUnavailableError } from './control-client.js';
import { callDuration, callTotal } from './metrics.js';

export type CallMode = 'sync' | 'async' | 'local';
export type CallResult = 'accepted' | 'denied' | 'callerror' | 'timeout';
/** Why a CALLERROR was sent. Only `dependency` and `internal` count against availability; `protocol` is the station's own fault. */
export type CallCategory = 'protocol' | 'dependency' | 'internal';

export interface OcppCallInfo {
  stationId: string;
  connectionId: string;
  ocppVersion: '1.6' | '2.0.1';
  action: string;
  messageId: string;
  /** The request payload, to tell a synchronous TransactionEvent (Started) from an asynchronous one. */
  payload: unknown;
  /** Is `action` one this gateway supports? An unsupported name is station-controlled text and must not become a label. */
  supported: (action: string) => boolean;
  logger: Logger;
}

export interface CallOutcome {
  reply: string;
  /** The error that produced a CALLERROR reply, if any. */
  error?: unknown;
}

/** Sync = the reply waits for Control (or the queue, for async) before it is sent; local = answered by the gateway alone. */
export function callMode(action: string, payload: unknown): CallMode {
  switch (action) {
    case 'Heartbeat':
      return 'local';
    case 'BootNotification':
    case 'Authorize':
    case 'StartTransaction':
      return 'sync';
    case 'TransactionEvent':
      // ADR 0007 T8: Started is always synchronous; Updated and Ended go through the queue.
      return (payload as { eventType?: unknown } | null)?.eventType === 'Started' ? 'sync' : 'async';
    default:
      return 'async';
  }
}

function causeChainHas(err: unknown, names: ReadonlySet<string>): boolean {
  let e: unknown = err;
  for (let i = 0; i < 4 && e instanceof Error; i++) {
    if (names.has(e.name)) return true;
    e = e.cause;
  }
  return false;
}
const TIMEOUT_NAMES: ReadonlySet<string> = new Set(['TimeoutError', 'AbortError']);

export function errorCategory(err: unknown): CallCategory {
  if (err instanceof ControlUnavailableError || err instanceof PublishUnavailableError) return 'dependency';
  // OcppCallError is thrown for a frame the station got wrong (unsupported action, schema violation, Boot rejected).
  if (err instanceof Error && err.name === 'OcppCallError') return 'protocol';
  return 'internal';
}

/** A CALLRESULT whose decision status is not Accepted: Boot Pending or Rejected, Authorize or StartTransaction not Accepted. */
export function isDenied(payload: unknown): boolean {
  if (typeof payload !== 'object' || payload === null) return false;
  const p = payload as { status?: unknown; idTagInfo?: { status?: unknown }; idTokenInfo?: { status?: unknown } };
  const status = typeof p.status === 'string' ? p.status : (p.idTagInfo?.status ?? p.idTokenInfo?.status);
  return typeof status === 'string' && status !== 'Accepted';
}

export interface Classified {
  result: CallResult;
  category?: CallCategory;
  errorCode?: string;
}

export function classifyReply(reply: string, error: unknown): Classified {
  let frame: unknown;
  try {
    frame = JSON.parse(reply);
  } catch {
    frame = undefined;
  }
  if (Array.isArray(frame) && frame[0] === 4) {
    return {
      result: causeChainHas(error, TIMEOUT_NAMES) ? 'timeout' : 'callerror',
      category: errorCategory(error),
      ...(typeof frame[2] === 'string' && { errorCode: frame[2] }),
    };
  }
  return { result: Array.isArray(frame) && isDenied(frame[2]) ? 'denied' : 'accepted' };
}

/**
 * Observes one station-initiated OCPP CALL: the root span (ADR 0010 D3), the `ocpp.call.*` metrics and one log line.
 * Chargers send no trace context, so the trace starts here and a new correlation ID is created. Station and message IDs are
 * span attributes and log fields; they are never metric labels.
 */
export function observeOcppCall(info: OcppCallInfo, run: () => Promise<CallOutcome>): Promise<string> {
  const messageType = info.supported(info.action) ? info.action : 'Unsupported';
  const mode = callMode(messageType, info.payload);
  const started = performance.now();
  return withSpan(
    `ocpp.call ${messageType}`,
    {
      kind: SpanKind.SERVER,
      parent: extractContext({}),
      attributes: {
        'ocpp.message_type': messageType,
        'ocpp.version': info.ocppVersion,
        'ocpp.message_id': info.messageId,
        'csms.station_id': info.stationId,
        'csms.connection_id': info.connectionId,
      },
    },
    async (span) => {
      const { reply, error } = await run();
      const durationMs = Math.round((performance.now() - started) * 100) / 100;
      const c = classifyReply(reply, error);
      span.setAttribute('ocpp.result', c.result);
      if (c.category) span.setAttribute('ocpp.error_category', c.category);
      if (c.result === 'callerror' || c.result === 'timeout') markSpanError(span, c.errorCode ?? 'CALLERROR');

      const labels = {
        messageType,
        ocppVersion: info.ocppVersion,
        mode,
        result: c.result,
        ...(c.category && { category: c.category }),
      };
      callTotal.add(1, labels);
      callDuration.record(durationMs, labels);

      const fields = { messageType, ocppMessageId: info.messageId, result: c.result, durationMs };
      if (c.result === 'callerror' || c.result === 'timeout') {
        // A station's own protocol mistake is information; a dependency or internal failure is a warning.
        info.logger[c.category === 'protocol' ? 'info' : 'warn'](
          { event: 'ocpp.call.failed', ...fields, category: c.category, ...(c.errorCode && { errorCode: c.errorCode }) },
          'OCPP call failed',
        );
      } else {
        // Heartbeat arrives from every station every few minutes: debug, so it does not dominate the log.
        info.logger[messageType === 'Heartbeat' ? 'debug' : 'info']({ event: 'ocpp.call.completed', ...fields }, 'OCPP call completed');
      }
      return reply;
    },
  );
}
