import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SpanKind } from '@opentelemetry/api';
import {
  CORRELATION_HEADER,
  currentCorrelationId,
  currentTraceparent,
  extractContext,
  injectTraceHeaders,
  instrumentHttpServer,
  linkFromTraceparent,
  newCorrelationId,
  withCorrelationId,
  withSpan,
  type HookRequest,
} from './tracing.js';
import { startTestTracing } from './testing.js';
import { createLogger } from './index.js';
import { Writable } from 'node:stream';
import { context, trace } from '@opentelemetry/api';

const tracing = startTestTracingOnce();
function startTestTracingOnce() {
  let t: ReturnType<typeof startTestTracing>;
  beforeAll(() => {
    t = startTestTracing();
  });
  afterAll(async () => {
    await t.stop();
  });
  beforeEach(() => t.reset());
  return { spans: () => t.spans() };
}

describe('withSpan', () => {
  it('nests spans and records a thrown error', async () => {
    await expect(
      withSpan('outer', {}, async () => {
        await withSpan('inner', { kind: SpanKind.CLIENT }, () => undefined);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const [inner, outer] = tracing.spans();
    expect(inner?.name).toBe('inner');
    expect(inner?.parentSpanContext?.spanId).toBe(outer?.spanContext().spanId);
    expect(outer?.status.code).toBe(2);
  });
});

describe('propagation', () => {
  it('a header carrier carries the trace and the correlation id to the extracting side', async () => {
    const carrier: Record<string, string> = {};
    let sentTraceId = '';
    await withCorrelationId('corr-1', () =>
      withSpan('client', { kind: SpanKind.CLIENT }, (span) => {
        sentTraceId = span.spanContext().traceId;
        injectTraceHeaders(carrier);
      }),
    );
    expect(carrier['traceparent']).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);
    expect(carrier[CORRELATION_HEADER]).toBe('corr-1');
    const ctx = extractContext(carrier);
    expect(currentCorrelationId(ctx)).toBe('corr-1');
    await withSpan('server', { parent: ctx, kind: SpanKind.SERVER }, () => undefined);
    const server = tracing.spans().find((s) => s.name === 'server');
    expect(server?.spanContext().traceId).toBe(sentTraceId);
  });

  it.each([['garbage'], ['00-xyz-abc-01'], ['']])('tolerates a malformed traceparent (%j): no parent, no throw', async (bad) => {
    const ctx = extractContext({ traceparent: bad });
    await withSpan('server', { parent: ctx }, () => undefined);
    expect(tracing.spans()[0]?.parentSpanContext).toBeUndefined();
  });

  it('creates a correlation id when none arrives, and rejects an unsafe one', () => {
    expect(currentCorrelationId(extractContext({}))).toMatch(/^[0-9a-f-]{36}$/);
    const evil = 'x\ninjected "log" line';
    expect(currentCorrelationId(extractContext({ [CORRELATION_HEADER]: evil }))).not.toBe(evil);
  });

  it('currentTraceparent and linkFromTraceparent round-trip, and a bad value gives no link', async () => {
    let tp: string | null = null;
    let spanId = '';
    await withSpan('row-writer', {}, (s) => {
      tp = currentTraceparent();
      spanId = s.spanContext().spanId;
    });
    expect(tp).not.toBeNull();
    expect(linkFromTraceparent(tp)?.context.spanId).toBe(spanId);
    expect(linkFromTraceparent('nonsense')).toBeUndefined();
    expect(linkFromTraceparent(null)).toBeUndefined();
    expect(currentTraceparent()).toBeNull();
  });
});

describe('instrumentHttpServer', () => {
  it('runs the request in a SERVER span that continues the caller and is named after the route', async () => {
    const hooks: Record<string, (req: HookRequest, reply: { statusCode: number }, done: () => void) => void> = {};
    instrumentHttpServer({ addHook: ((name: string, fn: never) => void (hooks[name] = fn)) as never });
    const req: HookRequest = {
      method: 'POST',
      url: '/internal/commands/abc/claim?x=1',
      headers: { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' },
      routeOptions: { url: '/internal/commands/:id/claim' },
    };
    let insideTraceId = '';
    await new Promise<void>((resolve) => {
      hooks['onRequest']!(req, { statusCode: 0 }, () => {
        insideTraceId = trace.getSpan(context.active())?.spanContext().traceId ?? '';
        resolve();
      });
    });
    hooks['onResponse']!(req, { statusCode: 409 }, () => undefined);
    const span = tracing.spans()[0];
    expect(insideTraceId).toBe('0af7651916cd43dd8448eb211c80319c');
    expect(span?.name).toBe('POST /internal/commands/:id/claim');
    expect(span?.kind).toBe(SpanKind.SERVER);
    expect(span?.attributes['http.response.status_code']).toBe(409);
    expect(span?.status.code).toBe(0);
  });

  it('skips health checks', () => {
    const hooks: Record<string, (req: HookRequest, reply: { statusCode: number }, done: () => void) => void> = {};
    instrumentHttpServer({ addHook: ((name: string, fn: never) => void (hooks[name] = fn)) as never });
    const req: HookRequest = { method: 'GET', url: '/healthz', headers: {} };
    hooks['onRequest']!(req, { statusCode: 0 }, () => undefined);
    hooks['onResponse']!(req, { statusCode: 200 }, () => undefined);
    expect(tracing.spans()).toHaveLength(0);
  });
});

describe('logger mixin', () => {
  it('adds traceId, spanId and correlationId inside a span, and nothing outside', async () => {
    const lines: string[] = [];
    const logger = createLogger('t', 'info', new Writable({ write: (c: Buffer, _e, cb) => (lines.push(c.toString()), cb()) }));
    logger.info('outside');
    const cid = newCorrelationId();
    let traceId = '';
    await withCorrelationId(cid, () =>
      withSpan('s', {}, (s) => {
        traceId = s.spanContext().traceId;
        logger.info('inside');
      }),
    );
    const [outside, inside] = lines.map((l) => JSON.parse(l) as Record<string, string>);
    expect(outside).not.toHaveProperty('traceId');
    expect(inside).toMatchObject({ traceId, correlationId: cid });
    expect(inside?.['spanId']).toMatch(/^[0-9a-f]{16}$/);
  });
});
