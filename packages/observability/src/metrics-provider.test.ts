import { describe, expect, it } from 'vitest';
import { createCounter, createHistogram } from './metrics.js';
import { startTestMetrics } from './testing.js';

describe('instruments and the moment the SDK starts', () => {
  it('an instrument used before the provider exists records once the provider is installed', async () => {
    const counter = createCounter('csms.test.late', 'test');
    const histogram = createHistogram('csms.test.late_duration', 'test');
    counter.add(1, { result: 'lost' }); // before the SDK: a no-op, as in a service that starts telemetry late
    histogram.record(5);

    const m = startTestMetrics();
    try {
      counter.add(2, { result: 'kept' });
      histogram.record(7, { result: 'kept' });
      expect(await m.total('csms.test.late', { result: 'kept' })).toBe(2);
      expect(await m.total('csms.test.late', { result: 'lost' })).toBe(0);
      expect((await m.read('csms.test.late_duration'))[0]).toMatchObject({ value: 1, sum: 7 });
    } finally {
      await m.stop();
    }
  });
});
