import { SpanKind, extractContext, markSpanError, withSpan } from '@csms/observability';

export interface OcppCallTraceInfo {
  stationId: string;
  connectionId: string;
  ocppVersion: '1.6' | '2.0.1';
  action: string;
  messageId: string;
}

/**
 * Root span of one station-initiated OCPP CALL (ADR 0010). Chargers send no trace context, so the trace starts here and
 * a new correlation ID is created. Everything the call triggers (the Control request, the SQS message and its
 * processing) joins this trace. Station and message IDs are span attributes: fine on a span, forbidden as metric labels.
 *
 * `run` returns the reply frame. A CALLERROR frame (`[4,...]`) marks the span as failed.
 */
export function traceOcppCall(info: OcppCallTraceInfo, run: () => Promise<string>): Promise<string> {
  return withSpan(
    `ocpp.call ${info.action}`,
    {
      kind: SpanKind.SERVER,
      parent: extractContext({}),
      attributes: {
        'ocpp.message_type': info.action,
        'ocpp.version': info.ocppVersion,
        'ocpp.message_id': info.messageId,
        'csms.station_id': info.stationId,
        'csms.connection_id': info.connectionId,
      },
    },
    async (span) => {
      const reply = await run();
      const failed = reply.startsWith('[4,');
      span.setAttribute('ocpp.reply', failed ? 'callerror' : 'callresult');
      if (failed) markSpanError(span, 'CALLERROR');
      return reply;
    },
  );
}
