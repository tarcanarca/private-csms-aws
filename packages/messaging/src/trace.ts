import type { MessageAttributeValue } from '@aws-sdk/client-sqs';
import { CORRELATION_HEADER, TRACEPARENT, extractContext, injectTraceHeaders, type Context } from '@csms/observability';

/**
 * Trace context in SQS message attributes (ADR 0010). SQS keeps attributes next to the body, so the envelope schema
 * stays untouched, and a message from a release without tracing simply has none.
 */
export const TRACE_ATTRIBUTE_NAMES = [TRACEPARENT, CORRELATION_HEADER] as const;

export function traceMessageAttributes(ctx?: Context): Record<string, MessageAttributeValue> {
  const carrier = injectTraceHeaders<Record<string, string>>({}, ctx);
  return Object.fromEntries(Object.entries(carrier).map(([k, v]) => [k, { DataType: 'String', StringValue: v }]));
}

/** Context of the sender. A missing or malformed attribute gives a fresh context, never an error. */
export function contextFromMessageAttributes(attrs: Record<string, MessageAttributeValue> | undefined): Context {
  const carrier: Record<string, string> = {};
  for (const name of TRACE_ATTRIBUTE_NAMES) {
    const v = attrs?.[name]?.StringValue;
    if (v) carrier[name] = v;
  }
  return extractContext(carrier);
}

/** Trace fields for a Redis wakeup hint (Redis has no message attributes), so the gateway's delivery joins the trace. */
export function traceWakeupFields(ctx?: Context): { traceparent?: string; correlationId?: string } {
  const c = injectTraceHeaders<Record<string, string>>({}, ctx);
  return {
    ...(c[TRACEPARENT] && { traceparent: c[TRACEPARENT] }),
    ...(c[CORRELATION_HEADER] && { correlationId: c[CORRELATION_HEADER] }),
  };
}
