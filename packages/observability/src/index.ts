import { context, isSpanContextValid, trace } from '@opentelemetry/api';
import { pino, type DestinationStream, type Logger } from 'pino';
import { currentCorrelationId } from './tracing.js';

export type { Logger };
export * from './tracing.js';
export * from './metrics.js';
export * from './telemetry.js';

/** Adds the active trace and correlation ID to every log line, so a log line can be found from its trace and back. */
export function traceMixin(): Record<string, string> {
  const out: Record<string, string> = {};
  const sc = trace.getSpan(context.active())?.spanContext();
  if (sc && isSpanContextValid(sc)) {
    out['traceId'] = sc.traceId;
    out['spanId'] = sc.spanId;
  }
  const cid = currentCorrelationId();
  if (cid) out['correlationId'] = cid;
  return out;
}

/** Structured logger. Secrets (passwords, auth headers, RFID tokens) are redacted. */
export function createLogger(
  service: string,
  level = process.env['LOG_LEVEL'] ?? 'info',
  destination?: DestinationStream,
): Logger {
  const options = {
    level,
    base: { service },
    mixin: traceMixin,
    redact: {
      paths: [
        'password',
        '*.password',
        'authorization',
        '*.authorization',
        'req.headers.authorization',
        'idTag',
        '*.idTag',
        '*.*.idTag',
        'payload.idTag',
        'req.body.idTag',
        // Driver group token (ADR 0009 D5): pseudonymous, kept out of ordinary logs.
        'driverGroupToken',
        '*.driverGroupToken',
        '*.*.driverGroupToken',
        'groupToken',
        '*.groupToken',
      ],
      censor: '[redacted]',
    },
  };
  return destination ? pino(options, destination) : pino(options);
}
