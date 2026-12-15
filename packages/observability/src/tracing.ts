import { randomUUID } from 'node:crypto';
import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  context,
  createContextKey,
  isSpanContextValid,
  propagation,
  trace,
  type Attributes,
  type Context,
  type Link,
  type Span,
} from '@opentelemetry/api';
import { createHistogram } from './metrics.js';

/**
 * Trace and correlation helpers (ADR 0010). Everything here works with the OpenTelemetry API only. With no SDK
 * started (telemetry disabled, unit tests) spans are no-ops, so callers never have to check a flag.
 *
 * Chargers send no trace context, so the Gateway starts the root span of each OCPP call. The context then travels in
 * `traceparent` (W3C) and `x-correlation-id`: HTTP headers between services, SQS message attributes through queues,
 * and a column in the outbox (apps cannot carry a context through a database row any other way).
 */

export const TRACEPARENT = 'traceparent';
export const CORRELATION_HEADER = 'x-correlation-id';
const TRACER_NAME = 'csms';
const CORRELATION_KEY = createContextKey('csms.correlationId');

export function newCorrelationId(): string {
  return randomUUID();
}

export function currentCorrelationId(ctx: Context = context.active()): string | undefined {
  const v = ctx.getValue(CORRELATION_KEY);
  return typeof v === 'string' ? v : undefined;
}

/** A correlation ID is echoed into logs and headers, so accept only a short, plain token from the outside. */
const SAFE_CORRELATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export function withCorrelationId<T>(correlationId: string, fn: () => T): T {
  return context.with(context.active().setValue(CORRELATION_KEY, correlationId), fn);
}

export interface SpanOptions {
  kind?: SpanKind;
  attributes?: Attributes;
  /** Defaults to the active context. */
  parent?: Context;
  links?: Link[];
}

/** Runs `fn` inside a new span, records a thrown error, and always ends the span. */
export async function withSpan<T>(name: string, options: SpanOptions, fn: (span: Span) => Promise<T> | T): Promise<T> {
  const parent = options.parent ?? context.active();
  const span = trace.getTracer(TRACER_NAME).startSpan(
    name,
    {
      kind: options.kind ?? SpanKind.INTERNAL,
      ...(options.attributes && { attributes: options.attributes }),
      ...(options.links && { links: options.links }),
    },
    parent,
  );
  try {
    return await context.with(trace.setSpan(parent, span), () => fn(span));
  } catch (err) {
    span.recordException(err as Error);
    span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
    throw err;
  } finally {
    span.end();
  }
}

/**
 * Starts a span that the caller ends. For work that has no single function scope, such as one span per row of a batch.
 * `ctx` is the context to hand to children or to inject into a carrier.
 */
export function startSpan(name: string, options: SpanOptions = {}): { span: Span; ctx: Context } {
  const parent = options.parent ?? context.active();
  const span = trace.getTracer(TRACER_NAME).startSpan(
    name,
    {
      kind: options.kind ?? SpanKind.INTERNAL,
      ...(options.attributes && { attributes: options.attributes }),
      ...(options.links && { links: options.links }),
    },
    parent,
  );
  return { span, ctx: trace.setSpan(parent, span) };
}

/** Context that continues a stored W3C traceparent (for example an outbox row's), or the active context if unusable. */
export function contextFromTraceparent(traceparent: string | null | undefined, base: Context = context.active()): Context {
  if (!traceparent) return base;
  const sc = trace.getSpanContext(propagation.extract(ROOT_CONTEXT, { [TRACEPARENT]: traceparent }));
  return sc && isSpanContextValid(sc) ? trace.setSpanContext(base, sc) : base;
}

/** Marks the span as failed without throwing (for outcomes that are results, not exceptions). */
export function markSpanError(span: Span, message: string): void {
  span.setStatus({ code: SpanStatusCode.ERROR, message });
}

/** Adds `traceparent` and `x-correlation-id` for the active context. Existing keys are kept. */
export function injectTraceHeaders<T extends Record<string, string>>(carrier: T, ctx: Context = context.active()): T {
  propagation.inject(ctx, carrier);
  const cid = currentCorrelationId(ctx);
  if (cid && !(CORRELATION_HEADER in carrier)) (carrier as Record<string, string>)[CORRELATION_HEADER] = cid;
  return carrier;
}

type Carrier = Record<string, string | string[] | undefined>;

function first(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/**
 * Context from incoming headers or message attributes. A missing or malformed `traceparent` yields a context
 * without a parent (the W3C propagator ignores it), and a missing correlation ID is created, so the caller always
 * gets a usable context.
 */
export function extractContext(carrier: Carrier): Context {
  const tp = first(carrier[TRACEPARENT]);
  const base = tp ? propagation.extract(ROOT_CONTEXT, { [TRACEPARENT]: tp }) : ROOT_CONTEXT;
  const raw = first(carrier[CORRELATION_HEADER]);
  const cid = raw && SAFE_CORRELATION_ID.test(raw) ? raw : newCorrelationId();
  return base.setValue(CORRELATION_KEY, cid);
}

/** The W3C `traceparent` of the active span, or null when there is none (no SDK, or the span is not recording). */
export function currentTraceparent(ctx: Context = context.active()): string | null {
  const span = trace.getSpan(ctx);
  if (!span || !isSpanContextValid(span.spanContext())) return null;
  const carrier: Record<string, string> = {};
  propagation.inject(ctx, carrier);
  return carrier[TRACEPARENT] ?? null;
}

/** A span link to the context stored with a row (for example an outbox row), or undefined when it is not usable. */
export function linkFromTraceparent(traceparent: string | null | undefined): Link | undefined {
  if (!traceparent) return undefined;
  const sc = trace.getSpanContext(propagation.extract(ROOT_CONTEXT, { [TRACEPARENT]: traceparent }));
  return sc && isSpanContextValid(sc) ? { context: sc } : undefined;
}

/** Collections whose next path segment is an identifier, and the fixed words that can follow them instead. */
const ID_AFTER = new Set(['stations', 'commands', 'reservations', 'sessions', 'incidents']);
const FIXED_WORDS = new Set(['authenticate', 'sweep', 'summary', 'reconcile']);

/** Low-cardinality span name for an outgoing request: `POST /internal/stations/:id/connectivity`. */
export function routeSpanName(method: string, path: string): string {
  const segs = (path.split('?')[0] ?? path).split('/');
  const route = segs.map((seg, i) => (i > 0 && ID_AFTER.has(segs[i - 1] ?? '') && !FIXED_WORDS.has(seg) ? ':id' : seg)).join('/');
  return `${method} ${route}`;
}

/**
 * `fetch` that runs in a CLIENT span and sends the trace context and correlation ID.
 * `spanName` must be low-cardinality (a route template, not a URL with IDs).
 */
export async function tracedFetch(spanName: string, input: URL | string, init: RequestInit = {}): Promise<Response> {
  const url = new URL(input);
  return withSpan(
    spanName,
    { kind: SpanKind.CLIENT, attributes: { 'http.request.method': init.method ?? 'GET', 'server.address': url.hostname, 'url.path': url.pathname } },
    async (span) => {
      const headers = new Headers(init.headers);
      const carrier: Record<string, string> = {};
      injectTraceHeaders(carrier);
      for (const [k, v] of Object.entries(carrier)) headers.set(k, v);
      const res = await fetch(url, { ...init, headers });
      span.setAttribute('http.response.status_code', res.status);
      if (res.status >= 500) markSpanError(span, `HTTP ${res.status}`);
      return res;
    },
  );
}

/** Minimal structural view of a Fastify instance, so this package does not depend on Fastify. */
export interface HookableApp {
  addHook(name: 'onRequest', fn: (req: HookRequest, reply: unknown, done: () => void) => void): unknown;
  addHook(name: 'onResponse', fn: (req: HookRequest, reply: { statusCode: number }, done: () => void) => void): unknown;
}
export interface HookRequest {
  method: string;
  url: string;
  headers: Carrier;
  routeOptions?: { url?: string | undefined };
}

const SERVER_SPANS = new WeakMap<object, { span: Span; startedAt: number }>();

/** `route` is the route template (or `unmatched`), never the URL; `result` is the status class: 2xx, 3xx, 4xx or 5xx. */
const serverDuration = createHistogram('csms.http.server.duration', 'Time to answer an HTTP request', 'ms', [
  5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000,
]);

/**
 * Starts a SERVER span for each HTTP request, continuing the caller's trace. The rest of the request runs inside the
 * span's context, so logs and child spans (database, queue) join it. The span is named after the route template.
 */
export function instrumentHttpServer(app: HookableApp, options: { ignorePaths?: string[] } = {}): void {
  const ignore = new Set(options.ignorePaths ?? ['/healthz', '/readyz']);
  app.addHook('onRequest', (req, _reply, done) => {
    const path = req.url.split('?')[0] ?? req.url;
    if (ignore.has(path)) return done();
    const parent = extractContext(req.headers);
    const span = trace.getTracer(TRACER_NAME).startSpan(
      `${req.method} ${path}`,
      { kind: SpanKind.SERVER, attributes: { 'http.request.method': req.method, 'url.path': path } },
      parent,
    );
    SERVER_SPANS.set(req, { span, startedAt: performance.now() });
    context.with(trace.setSpan(parent, span), () => done());
  });
  app.addHook('onResponse', (req, reply, done) => {
    const entry = SERVER_SPANS.get(req);
    if (entry) {
      const { span, startedAt } = entry;
      const route = req.routeOptions?.url;
      // An unknown path (a scanner) has no route template, so it must not become a label value of its own.
      serverDuration.record(performance.now() - startedAt, { route: route ?? 'unmatched', result: `${Math.floor(reply.statusCode / 100)}xx` });
      if (route) {
        span.updateName(`${req.method} ${route}`);
        span.setAttribute('http.route', route);
      }
      span.setAttribute('http.response.status_code', reply.statusCode);
      if (reply.statusCode >= 500) markSpanError(span, `HTTP ${reply.statusCode}`);
      span.end();
      SERVER_SPANS.delete(req);
    }
    done();
  });
}

export { SpanKind, SpanStatusCode };
export type { Attributes, Context, Link, Span };
