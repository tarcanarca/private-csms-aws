import { context, metrics, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { AggregationTemporality, DataPointType, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider, type ReadableSpan } from '@opentelemetry/sdk-trace';

/**
 * Starts an in-memory tracer for tests, so a test can assert which spans exist and how they are linked. The global
 * OpenTelemetry API can be registered once per process, so call it in `beforeAll` and `stop()` in `afterAll`.
 */
export function startTestTracing(): { spans(): ReadableSpan[]; reset(): void; stop(): Promise<void> } {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  const cm = new AsyncLocalStorageContextManager().enable();
  context.setGlobalContextManager(cm);
  trace.setGlobalTracerProvider(provider);
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  return {
    spans: () => exporter.getFinishedSpans(),
    reset: () => exporter.reset(),
    stop: async () => {
      await provider.shutdown();
      cm.disable();
      trace.disable();
      context.disable();
      propagation.disable();
    },
  };
}

export interface MetricPoint {
  labels: Record<string, string>;
  /** A sum: the value. A histogram: the number of recordings. A gauge: the last value. */
  value: number;
  /** Histograms only: the sum of the recorded values. */
  sum?: number;
}

/**
 * In-memory metrics for tests. `read(name)` returns what was recorded since the last `reset()`, one point per label set.
 * Register it once per test file (the global meter provider can be set once per process) and call `reset()` in `beforeEach`.
 */
export function startTestMetrics(): {
  read(name: string): Promise<MetricPoint[]>;
  /** Total of a counter or histogram count for the label subset, 0 when nothing matches. */
  total(name: string, labels?: Record<string, string>): Promise<number>;
  reset(): Promise<void>;
  stop(): Promise<void>;
} {
  const exporter = new InMemoryMetricExporter(AggregationTemporality.DELTA);
  const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 });
  const provider = new MeterProvider({ readers: [reader] });
  metrics.setGlobalMeterProvider(provider);

  async function read(name: string): Promise<MetricPoint[]> {
    await reader.forceFlush();
    const byKey = new Map<string, MetricPoint>();
    for (const rm of exporter.getMetrics()) {
      for (const sm of rm.scopeMetrics) {
        for (const m of sm.metrics) {
          if (m.descriptor.name !== name) continue;
          for (const dp of m.dataPoints) {
            const labels = Object.fromEntries(Object.entries(dp.attributes ?? {}).map(([k, v]) => [k, String(v)]));
            const key = JSON.stringify(Object.entries(labels).sort());
            const raw = dp.value as unknown;
            const isHistogram = typeof raw === 'object' && raw !== null;
            const value = isHistogram ? ((raw as { count: number }).count) : Number(raw);
            const sum = isHistogram ? ((raw as { sum?: number }).sum ?? 0) : undefined;
            const prev = byKey.get(key);
            const isGauge = m.dataPointType === DataPointType.GAUGE;
            byKey.set(key, {
              labels,
              value: isGauge ? value : (prev?.value ?? 0) + value,
              ...(sum !== undefined && { sum: (prev?.sum ?? 0) + sum }),
            });
          }
        }
      }
    }
    return [...byKey.values()];
  }
  return {
    read,
    async total(name, labels = {}) {
      const points = await read(name);
      return points.filter((p) => Object.entries(labels).every(([k, v]) => p.labels[k] === v)).reduce((n, p) => n + p.value, 0);
    },
    async reset() {
      await reader.forceFlush();
      exporter.reset();
    },
    async stop() {
      await provider.shutdown();
      metrics.disable();
    },
  };
}
