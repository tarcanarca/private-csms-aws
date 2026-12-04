import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  classifyIncoming,
  completenessOf,
  EMPTY_STREAM,
  meterStartFrom,
  meterStopFrom,
  missingSeqNos,
  planProjection,
  positionOf,
  recordIncoming,
  type ProjectionStep,
  type StoredTransactionEvent,
  type StreamState,
  type TransactionEventData,
  type TransactionEventType,
} from './transaction-events.js';

const T0 = Date.UTC(2026, 11, 4, 10, 0, 0);
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const reading = (wh: number, s: number, context?: string) => ({
  timestamp: at(s),
  sampledValue: [{ value: String(wh), measurand: 'Energy.Active.Import.Register', unit: 'Wh', ...(context && { context }) }],
});
function ev(eventType: TransactionEventType, seqNo: number, extra: Partial<TransactionEventData> = {}): TransactionEventData {
  return { eventType, seqNo, timestamp: at(seqNo), triggerReason: 'MeterValuePeriodic', ...extra };
}

/** In-memory store + projection, the way Control drives it: classify, store, record, project, apply. */
class Sim {
  stream: StreamState = EMPTY_STREAM;
  stored = new Map<number, { e: StoredTransactionEvent; hash: string }>();
  applied: number[] = [];
  meter: string[] = [];
  chargingState: string | null = null;
  completed: ProjectionStep | null = null;
  outbox: string[] = [];
  created = 0;

  receive(d: TransactionEventData, hash = JSON.stringify(d)): string {
    const c = classifyIncoming(this.stream, this.stored.get(d.seqNo)?.hash ?? null, { ...d, payloadHash: hash });
    if (c.kind !== 'new') return c.kind;
    this.stored.set(d.seqNo, { e: { seqNo: d.seqNo, data: d, applied: false }, hash });
    this.stream = recordIncoming(this.stream, d);
    const { steps, next } = planProjection(this.stream, [...this.stored.values()].map((x) => x.e));
    for (const s of steps) {
      if (s.kind === 'createSession') this.created++;
      if (s.kind === 'applyMeter') for (const mv of s.meterValue) for (const v of mv.sampledValue) if (!this.meter.includes(v.value)) this.meter.push(v.value);
      if (s.kind === 'setChargingState') this.chargingState = s.chargingState;
      if (s.kind === 'complete') this.completed = s;
      if (s.kind === 'outbox') this.outbox.push(s.eventType);
      if (s.kind === 'markApplied') {
        this.stored.get(s.seqNo)!.e.applied = true;
        this.applied.push(s.seqNo);
      }
    }
    this.stream = { ...next, sessionId: this.created ? 'sid' : null };
    if (d.eventType === 'Started') return 'applied';
    if (positionOf(this.stream, d.seqNo) === 'outside') return 'stale';
    return this.stored.get(d.seqNo)!.e.applied ? 'applied' : 'buffered';
  }
  missing() {
    return missingSeqNos(this.stream, this.stored.keys());
  }
}

function lifecycle(base: number, updates: number) {
  const started = ev('Started', base, { triggerReason: 'Authorized', chargingState: 'EVConnected', meterValue: [reading(1000, 0, 'Transaction.Begin')] });
  const ups = Array.from({ length: updates }, (_, i) => ev('Updated', base + 1 + i, { chargingState: 'Charging', meterValue: [reading(1100 + i * 100, i + 1)] }));
  const ended = ev('Ended', base + updates + 1, {
    triggerReason: 'EVCommunicationLost', stoppedReason: 'EVDisconnected', chargingState: 'Idle',
    meterValue: [reading(5000, updates + 2, 'Transaction.End')],
  });
  return { started, ups, ended, all: [started, ...ups, ended] };
}

describe('planProjection and classification (ADR 0007 T7 to T10)', () => {
  it('applies an in-order lifecycle', () => {
    const { all } = lifecycle(0, 2);
    const sim = new Sim();
    expect(all.map((e) => sim.receive(e))).toEqual(['applied', 'applied', 'applied', 'applied']);
    expect(sim.applied).toEqual([0, 1, 2, 3]);
    expect(sim.outbox).toEqual(['SessionStarted', 'SessionEnded']);
    expect(sim.completed).toMatchObject({ stop: { meterStopWh: 5000, reason: 'EVDisconnected', stoppedAt: at(3) } });
    expect(sim.chargingState).toBe('Idle');
    expect(completenessOf(sim.stream)).toBe('Complete');
  });

  it('buffers events that arrive before Started and applies them when it arrives', () => {
    const { started, ups, ended } = lifecycle(0, 2);
    const sim = new Sim();
    expect([ended, ups[1]!, ups[0]!].map((e) => sim.receive(e))).toEqual(['buffered', 'buffered', 'buffered']);
    expect(sim.created).toBe(0);
    expect(sim.receive(started)).toBe('applied');
    expect(sim.applied).toEqual([0, 1, 2, 3]);
    expect(completenessOf(sim.stream)).toBe('Complete');
  });

  it('reports Incomplete with the missing seqNos while a gap stays open, Complete once filled', () => {
    const { started, ups, ended } = lifecycle(10, 3);
    const sim = new Sim();
    sim.receive(started);
    sim.receive(ups[0]!);
    expect(sim.receive(ended)).toBe('buffered');
    expect(completenessOf(sim.stream)).toBe('Incomplete');
    expect(sim.missing()).toEqual([12, 13]);
    expect(sim.receive(ups[2]!)).toBe('buffered');
    expect(sim.missing()).toEqual([12]);
    expect(sim.outbox).toEqual(['SessionStarted']);
    expect(sim.receive(ups[1]!)).toBe('applied');
    expect(completenessOf(sim.stream)).toBe('Complete');
    expect(sim.missing()).toEqual([]);
    expect(sim.outbox).toEqual(['SessionStarted', 'SessionEnded']);
  });

  it('is Active without an Ended, even with a gap', () => {
    const { started, ups } = lifecycle(0, 3);
    const sim = new Sim();
    sim.receive(started);
    sim.receive(ups[2]!);
    expect(completenessOf(sim.stream)).toBe('Active');
    expect(sim.missing()).toEqual([]);
  });

  it('works with a running station counter: the base is the Started seqNo (T7)', () => {
    const { all } = lifecycle(4711, 1);
    const sim = new Sim();
    for (const e of all) sim.receive(e);
    expect(sim.applied).toEqual([4711, 4712, 4713]);
  });

  it('stores but never applies a seqNo below the base or above the Ended', () => {
    const { started, ended } = lifecycle(5, 0);
    const sim = new Sim();
    expect(sim.receive(ev('Updated', 3))).toBe('buffered');
    sim.receive(started);
    expect(sim.receive(ev('Updated', 4))).toBe('stale');
    sim.receive(ended);
    expect(sim.receive(ev('Updated', 9))).toBe('stale');
    expect(sim.applied).toEqual([5, 6]);
    expect(sim.stored.size).toBe(5);
    expect(completenessOf(sim.stream)).toBe('Complete');
  });

  it('treats the same seqNo with the same payload as a duplicate and with another payload as a conflict', () => {
    const { started, ups } = lifecycle(0, 1);
    const sim = new Sim();
    sim.receive(started);
    sim.receive(ups[0]!);
    expect(sim.receive(ups[0]!)).toBe('duplicate');
    expect(sim.receive(started)).toBe('duplicate');
    expect(sim.receive({ ...ups[0]!, chargingState: 'SuspendedEV' })).toBe('conflict');
    expect(sim.applied).toEqual([0, 1]);
  });

  it('refuses a second Ended or Started with another seqNo', () => {
    const { started, ended } = lifecycle(0, 1);
    const sim = new Sim();
    sim.receive(started);
    sim.receive(ended);
    expect(sim.receive(ev('Ended', 7))).toBe('conflict');
    expect(sim.receive(ev('Started', 9))).toBe('conflict');
  });
});

describe('meter readings', () => {
  it('takes the Transaction.Begin / Transaction.End register value, else earliest / latest', () => {
    expect(meterStartFrom([reading(300, 5), reading(100, 1), reading(200, 9, 'Transaction.Begin')])).toBe(200);
    expect(meterStartFrom([reading(300, 5), reading(100, 1)])).toBe(100);
    expect(meterStopFrom([reading(900, 9), reading(950, 3, 'Transaction.End')])).toBe(950);
    expect(meterStopFrom([reading(900, 9), reading(800, 3)])).toBe(900);
  });
  it('converts kWh and ignores phase readings and other measurands', () => {
    const v = (value: string, extra: Record<string, string>) => ({ timestamp: at(0), sampledValue: [{ value, ...extra }] });
    expect(meterStartFrom([v('1.5', { unit: 'kWh' })])).toBe(1500);
    expect(meterStartFrom([v('7', { phase: 'L1' }), v('8', { measurand: 'Power.Active.Import' })])).toBeNull();
    expect(meterStopFrom([])).toBeNull();
  });
});

// Property (ADR 0007 R2, TESTING.md property-based testing): every delivery order of a complete event set,
// with duplicates, reaches the same final projection as in-order delivery.
describe('ordering property', () => {
  it('converges for every permutation with duplicates', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1000 }),
        fc.integer({ min: 0, max: 6 }),
        fc.array(fc.nat(), { maxLength: 4 }),
        fc.infiniteStream(fc.nat()),
        (base, updates, dupPicks, order) => {
          const { all } = lifecycle(base, updates);
          const reference = new Sim();
          for (const e of all) reference.receive(e);
          const deliveries = [...all, ...dupPicks.map((i) => all[i % all.length]!)];
          // Started is the synchronous call: it can arrive after async events, never twice in a different form.
          const shuffled = deliveries.map((e) => ({ e, k: order.next().value as number })).sort((a, b) => a.k - b.k).map((x) => x.e);
          const sim = new Sim();
          for (const e of shuffled) expect(sim.receive(e)).not.toBe('conflict');
          expect(sim.applied).toEqual(reference.applied);
          expect(sim.created).toBe(1);
          expect(sim.outbox).toEqual(['SessionStarted', 'SessionEnded']);
          expect(sim.completed).toEqual(reference.completed);
          expect([...sim.meter].sort()).toEqual([...reference.meter].sort());
          expect(sim.chargingState).toBe(reference.chargingState);
          expect(completenessOf(sim.stream)).toBe('Complete');
        },
      ),
      { numRuns: 300 },
    );
  });
});
