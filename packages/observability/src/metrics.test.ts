import { describe, expect, it } from 'vitest';
import { ALLOWED_METRIC_LABELS, MetricLabelError, checkMetricLabels, createCounter } from './metrics.js';

describe('metric label allowlist (ADR 0010)', () => {
  it.each(['stationId', 'sessionId', 'transactionId', 'commandId', 'idTag', 'connectionId'])('rejects %s', (label) => {
    expect(() => checkMetricLabels({ [label]: 'x' }, true)).toThrow(MetricLabelError);
  });
  it('accepts the whole vocabulary', () => {
    const all = Object.fromEntries(ALLOWED_METRIC_LABELS.map((l) => [l, 'v']));
    expect(checkMetricLabels(all, true)).toEqual(all);
  });
  it('in production a forbidden label is dropped instead of breaking the caller', () => {
    expect(checkMetricLabels({ result: 'accepted', stationId: 'CP-1' }, false)).toEqual({ result: 'accepted' });
  });
  it('an instrument validates on use, and is a no-op without an SDK', () => {
    const c = createCounter('csms.test.count', 'test');
    expect(() => c.add(1, { result: 'ok' })).not.toThrow();
    expect(() => c.add(1, { stationId: 'CP-1' } as never)).toThrow(MetricLabelError);
  });
});
