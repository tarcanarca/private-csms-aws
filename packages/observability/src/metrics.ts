import { metrics, type Attributes, type Counter, type Histogram } from '@opentelemetry/api';

/**
 * Metric helpers (ADR 0010). One rule: metric labels are a small, fixed vocabulary. A label whose value can take
 * many values (a station, session, transaction or command ID) makes the number of time series, and the CloudWatch
 * bill, grow without bound. Per-entity detail belongs in logs and span attributes.
 */
export const ALLOWED_METRIC_LABELS = [
  'service',
  'messageType',
  'ocppVersion',
  'result',
  'mode',
  'outcome',
  'category',
  'state',
  'type',
  'severity',
  'reason',
  'loop',
  'queue',
  'route',
] as const;
export type MetricLabel = (typeof ALLOWED_METRIC_LABELS)[number];
export type MetricLabels = Partial<Record<MetricLabel, string>>;

const ALLOWED = new Set<string>(ALLOWED_METRIC_LABELS);

export class MetricLabelError extends Error {
  constructor(readonly labels: string[]) {
    super(`Metric label(s) not allowed: ${labels.join(', ')}. Allowed: ${ALLOWED_METRIC_LABELS.join(', ')}.`);
    this.name = 'MetricLabelError';
  }
}

/**
 * Returns the labels that are allowed. A forbidden label is a programming error: outside production it throws, so a
 * test catches it. In production it is dropped, because telemetry must never break a charging request.
 */
export function checkMetricLabels(labels: Record<string, string> | undefined, strict = process.env['NODE_ENV'] !== 'production'): Attributes {
  if (!labels) return {};
  const bad = Object.keys(labels).filter((k) => !ALLOWED.has(k));
  if (bad.length > 0 && strict) throw new MetricLabelError(bad);
  return Object.fromEntries(Object.entries(labels).filter(([k]) => ALLOWED.has(k)));
}

export interface CsmsCounter {
  add(value: number, labels?: MetricLabels): void;
}
export interface CsmsHistogram {
  record(value: number, labels?: MetricLabels): void;
}

const METER = 'csms';
/** Names are `csms.<area>.<name>`; the catalogue is in docs/OBSERVABILITY.md. */
function meter() {
  return metrics.getMeter(METER);
}

/**
 * The metrics API has no proxy provider: an instrument made before the SDK started stays a no-op for good. Instruments are
 * therefore created on first use and again when the global provider changes (the SDK starting, or a test installing its own).
 */
function perProvider<T>(create: () => T): () => T {
  let cached: { provider: unknown; instrument: T } | undefined;
  return () => {
    const provider = metrics.getMeterProvider();
    if (cached?.provider !== provider) cached = { provider, instrument: create() };
    return cached.instrument;
  };
}

export function createCounter(name: string, description: string, unit = '1'): CsmsCounter {
  const get = perProvider<Counter>(() => meter().createCounter(name, { description, unit }));
  return {
    add(value, labels) {
      get().add(value, checkMetricLabels(labels as Record<string, string> | undefined));
    },
  };
}

export function createHistogram(name: string, description: string, unit = 'ms', boundaries?: number[]): CsmsHistogram {
  const get = perProvider<Histogram>(() =>
    meter().createHistogram(name, { description, unit, ...(boundaries && { advice: { explicitBucketBoundaries: boundaries } }) }),
  );
  return {
    record(value, labels) {
      get().record(value, checkMetricLabels(labels as Record<string, string> | undefined));
    },
  };
}

/**
 * A gauge read when the SDK collects. `read` returns one value per label set, so a gauge such as
 * `csms.incidents.open` can be split by type and severity. Call this once at startup.
 */
export function createObservableGauge(
  name: string,
  description: string,
  read: () => Array<{ value: number; labels?: MetricLabels }> | Promise<Array<{ value: number; labels?: MetricLabels }>>,
  unit = '1',
): void {
  const gauge = meter().createObservableGauge(name, { description, unit });
  gauge.addCallback(async (result) => {
    for (const { value, labels } of await read()) result.observe(value, checkMetricLabels(labels as Record<string, string> | undefined));
  });
}
