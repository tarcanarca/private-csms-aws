import type { Attributes, Context, Link, SpanKind } from '@opentelemetry/api';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { AwsInstrumentation } from '@opentelemetry/instrumentation-aws-sdk';
import { IORedisInstrumentation } from '@opentelemetry/instrumentation-ioredis';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { ParentBasedSampler, TraceIdRatioBasedSampler, SamplingDecision, type Sampler, type SamplingResult } from '@opentelemetry/sdk-trace';

export interface TelemetryConfig {
  enabled: boolean;
  serviceName: string;
  /** OTLP/HTTP endpoint of the collector (the ADOT sidecar in AWS, infrastructure/config/otel-collector.yaml locally). */
  endpoint: string;
  /** Share of root traces that are recorded. Dev uses 1. */
  sampleRatio: number;
  /** Heartbeat arrives from every station every few minutes and is rarely interesting, so it is sampled lightly. */
  heartbeatSampleRatio: number;
  metricIntervalMs: number;
}

function ratio(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) throw new Error(`${name} must be a number from 0 to 1, got "${raw}"`);
  return n;
}

/** Telemetry is off unless TELEMETRY_ENABLED=true, so tests and a plain `npm run dev:*` need no collector. */
export function loadTelemetryConfig(service: string, env: NodeJS.ProcessEnv = process.env): TelemetryConfig {
  const interval = Number(env['TELEMETRY_METRIC_INTERVAL_MS'] ?? 60_000);
  if (!Number.isInteger(interval) || interval < 1_000) throw new Error('TELEMETRY_METRIC_INTERVAL_MS must be an integer of at least 1000');
  return {
    enabled: env['TELEMETRY_ENABLED'] === 'true',
    serviceName: env['OTEL_SERVICE_NAME'] || service,
    endpoint: env['OTEL_EXPORTER_OTLP_ENDPOINT'] || 'http://localhost:4318',
    sampleRatio: ratio(env['TELEMETRY_SAMPLE_RATIO'], 1, 'TELEMETRY_SAMPLE_RATIO'),
    heartbeatSampleRatio: ratio(env['TELEMETRY_HEARTBEAT_SAMPLE_RATIO'], 0.05, 'TELEMETRY_HEARTBEAT_SAMPLE_RATIO'),
    metricIntervalMs: interval,
  };
}

/** Root spans named `ocpp.call Heartbeat` use their own, lower ratio. Children follow their parent (ParentBased). */
export function createSampler(cfg: Pick<TelemetryConfig, 'sampleRatio' | 'heartbeatSampleRatio'>): Sampler {
  const normal = new TraceIdRatioBasedSampler(cfg.sampleRatio);
  const heartbeat = new TraceIdRatioBasedSampler(cfg.heartbeatSampleRatio);
  const root: Sampler = {
    shouldSample(ctx: Context, traceId: string, name: string, _kind: SpanKind, _attrs: Attributes, _links: Link[]): SamplingResult {
      return (name === HEARTBEAT_SPAN_NAME ? heartbeat : normal).shouldSample(ctx, traceId);
    },
    toString: () => `CsmsRootSampler{${cfg.sampleRatio},heartbeat=${cfg.heartbeatSampleRatio}}`,
  };
  return new ParentBasedSampler({ root });
}
export const HEARTBEAT_SPAN_NAME = 'ocpp.call Heartbeat';
export { SamplingDecision };

export interface Telemetry {
  readonly enabled: boolean;
  shutdown(): Promise<void>;
}

/**
 * Starts the OpenTelemetry SDK. Call it from a module that the entry point imports FIRST (apps/*\/src/telemetry.ts):
 * the pg, ioredis and AWS SDK instrumentations patch a library when it is first loaded, so they must be registered
 * before it. Context propagation between services is explicit (tracing.ts) and does not depend on that order.
 */
export function startTelemetry(service: string, env: NodeJS.ProcessEnv = process.env): Telemetry {
  const cfg = loadTelemetryConfig(service, env);
  if (!cfg.enabled) return { enabled: false, shutdown: async () => undefined };
  const sdk = new NodeSDK({
    serviceName: cfg.serviceName,
    sampler: createSampler(cfg),
    traceExporter: new OTLPTraceExporter({ url: `${cfg.endpoint}/v1/traces` }),
    metricReaders: [
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({ url: `${cfg.endpoint}/v1/metrics` }),
        exportIntervalMillis: cfg.metricIntervalMs,
      }),
    ],
    instrumentations: [new PgInstrumentation(), new IORedisInstrumentation(), new AwsInstrumentation()],
  });
  sdk.start();
  return {
    enabled: true,
    shutdown: async () => {
      try {
        await sdk.shutdown();
      } catch {
        // Losing the last batch of telemetry must not block a graceful stop.
      }
    },
  };
}
