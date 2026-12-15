import { describe, expect, it } from 'vitest';
import { SpanKind } from '@opentelemetry/api';
import { ROOT_CONTEXT } from '@opentelemetry/api';
import { HEARTBEAT_SPAN_NAME, createSampler, loadTelemetryConfig, startTelemetry } from './telemetry.js';

describe('loadTelemetryConfig', () => {
  it('is disabled by default, so tests and plain dev runs need no collector', () => {
    const cfg = loadTelemetryConfig('svc', {});
    expect(cfg).toMatchObject({ enabled: false, serviceName: 'svc', sampleRatio: 1, endpoint: 'http://localhost:4318' });
  });
  it('reads the environment', () => {
    const cfg = loadTelemetryConfig('svc', { TELEMETRY_ENABLED: 'true', OTEL_SERVICE_NAME: 'x', TELEMETRY_SAMPLE_RATIO: '0.25', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318' });
    expect(cfg).toMatchObject({ enabled: true, serviceName: 'x', sampleRatio: 0.25, endpoint: 'http://c:4318' });
  });
  it.each([['TELEMETRY_SAMPLE_RATIO', '2'], ['TELEMETRY_SAMPLE_RATIO', 'abc'], ['TELEMETRY_HEARTBEAT_SAMPLE_RATIO', '-1'], ['TELEMETRY_METRIC_INTERVAL_MS', '5']])(
    'rejects %s=%s',
    (k, v) => {
      expect(() => loadTelemetryConfig('svc', { [k]: v })).toThrow(k);
    },
  );
});

describe('startTelemetry', () => {
  it('is a no-op when disabled', async () => {
    const t = startTelemetry('svc', {});
    expect(t.enabled).toBe(false);
    await expect(t.shutdown()).resolves.toBeUndefined();
  });
});

describe('createSampler', () => {
  const sample = (s: ReturnType<typeof createSampler>, name: string, traceId: string) =>
    s.shouldSample(ROOT_CONTEXT, traceId, name, SpanKind.SERVER, {}, []).decision;
  it('records every root at ratio 1, and Heartbeat at its own ratio', () => {
    const all = createSampler({ sampleRatio: 1, heartbeatSampleRatio: 0 });
    expect(sample(all, 'ocpp.call BootNotification', 'ffffffffffffffffffffffffffffffff')).toBe(2);
    expect(sample(all, HEARTBEAT_SPAN_NAME, '00000000000000000000000000000001')).toBe(0);
  });
});
