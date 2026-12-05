import type { MeterSample } from '@csms/domain-sessions';
import type { Queryable } from './db.js';

/** Inserts samples not stored yet (dedup on fingerprint). Returns the number inserted. */
export async function insertMeterSamples(q: Queryable, sessionId: string, samples: readonly MeterSample[]): Promise<number> {
  if (samples.length === 0) return 0;
  const cols = 11;
  const values: unknown[] = [];
  const tuples = samples.map((m, i) => {
    values.push(
      sessionId, m.sampledAt, m.measurand, m.phase, m.location, m.unit, m.context, m.format, m.value,
      m.valueNumeric, m.fingerprint,
    );
    return `(${Array.from({ length: cols }, (_, j) => `$${i * cols + j + 1}`).join(', ')})`;
  });
  const { rowCount } = await q.query(
    `INSERT INTO session.meter_value
       (session_id, sampled_at, measurand, phase, location, unit, context, format, value, value_numeric, fingerprint)
     VALUES ${tuples.join(', ')}
     ON CONFLICT ON CONSTRAINT meter_value_dedup DO NOTHING`,
    values,
  );
  return rowCount ?? 0;
}
