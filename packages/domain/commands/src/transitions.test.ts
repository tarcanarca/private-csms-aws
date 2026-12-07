import type { CommandOutcomeKind, CommandState } from '@csms/contracts';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  applyClaim,
  applyExpiry,
  applyMatchWindowElapsed,
  applyObservation,
  applyOutcome,
  applyStaleDispatch,
  isTerminal,
  NO_CHANGE,
  type Transition,
} from './index.js';

const STATES: CommandState[] = ['Queued', 'Dispatched', 'Acknowledged', 'Indeterminate', 'Completed', 'Rejected', 'Failed', 'Expired'];
const OUTCOMES: CommandOutcomeKind[] = ['Accepted', 'Rejected', 'CallError', 'Timeout', 'ConnectionLost', 'InvalidResponse'];
const state = fc.constantFrom(...STATES);

describe('ADR 0008 transition table', () => {
  it('Queued -> Dispatched on claim, Expired on TTL', () => {
    expect(applyClaim('Queued')).toBe('Dispatched');
    expect(applyExpiry('Queued')).toBe('Expired');
  });
  it.each([
    ['Accepted', 'Acknowledged'],
    ['Rejected', 'Rejected'],
    ['CallError', 'Failed'],
    ['Timeout', 'Indeterminate'],
    ['ConnectionLost', 'Indeterminate'],
    ['InvalidResponse', 'Indeterminate'],
  ] as const)('Dispatched + %s -> %s', (outcome, to) => {
    expect(applyOutcome('Dispatched', outcome)).toBe(to);
  });
  it('Dispatched + stale sweep -> Indeterminate', () => {
    expect(applyStaleDispatch('Dispatched')).toBe('Indeterminate');
  });
  it('Indeterminate + late Accepted/Rejected resolves, other outcomes change nothing', () => {
    expect(applyOutcome('Indeterminate', 'Accepted')).toBe('Acknowledged');
    expect(applyOutcome('Indeterminate', 'Rejected')).toBe('Rejected');
    for (const o of ['CallError', 'Timeout', 'ConnectionLost', 'InvalidResponse'] as const) {
      expect(applyOutcome('Indeterminate', o)).toBe(NO_CHANGE);
    }
  });
  it.each(['Dispatched', 'Acknowledged', 'Indeterminate'] as const)('%s + matching observation -> Completed', (s) => {
    expect(applyObservation(s)).toBe('Completed');
  });
  it('Acknowledged + match window elapsed -> Failed', () => {
    expect(applyMatchWindowElapsed('Acknowledged')).toBe('Failed');
  });
  it('Indeterminate + match window elapsed -> Failed', () => {
    expect(applyMatchWindowElapsed('Indeterminate')).toBe('Failed');
  });
  it('reorder: Accepted after Completed only records evidence', () => {
    expect(applyOutcome('Completed', 'Accepted')).toBe(NO_CHANGE);
  });
  it('Queued ignores outcomes, observations and the stale and match sweeps', () => {
    for (const o of OUTCOMES) expect(applyOutcome('Queued', o)).toBe(NO_CHANGE);
    expect(applyObservation('Queued')).toBe(NO_CHANGE);
    expect(applyStaleDispatch('Queued')).toBe(NO_CHANGE);
    expect(applyMatchWindowElapsed('Queued')).toBe(NO_CHANGE);
  });
  it('claim and the sweeps only act on their source state', () => {
    for (const s of STATES) {
      if (s !== 'Queued') expect(applyExpiry(s)).toBe(NO_CHANGE);
      if (s !== 'Dispatched') expect(applyStaleDispatch(s)).toBe(NO_CHANGE);
      if (s !== 'Acknowledged' && s !== 'Indeterminate') expect(applyMatchWindowElapsed(s)).toBe(NO_CHANGE);
      if (s !== 'Queued') expect(applyClaim(s)).toBe(NO_CHANGE);
    }
  });
});

type Event =
  | { t: 'claim' }
  | { t: 'outcome'; o: CommandOutcomeKind }
  | { t: 'observation' }
  | { t: 'expiry' }
  | { t: 'stale' }
  | { t: 'window' };
const event: fc.Arbitrary<Event> = fc.oneof(
  fc.constant<Event>({ t: 'claim' }),
  fc.constantFrom(...OUTCOMES).map<Event>((o) => ({ t: 'outcome', o })),
  fc.constant<Event>({ t: 'observation' }),
  fc.constant<Event>({ t: 'expiry' }),
  fc.constant<Event>({ t: 'stale' }),
  fc.constant<Event>({ t: 'window' }),
);

function step(s: CommandState, e: Event): Transition {
  switch (e.t) {
    case 'claim':
      return applyClaim(s);
    case 'outcome':
      return applyOutcome(s, e.o);
    case 'observation':
      return applyObservation(s);
    case 'expiry':
      return applyExpiry(s);
    case 'stale':
      return applyStaleDispatch(s);
    case 'window':
      return applyMatchWindowElapsed(s);
  }
}

/** Tiny model of one command: each claim creates an attempt; a send is allowed once, on a Dispatched command. */
interface Model {
  state: CommandState;
  attempts: { sent: boolean }[];
}
type ModelEvent = Event | { t: 'send'; attempt: number };
const modelEvent: fc.Arbitrary<ModelEvent> = fc.oneof(event, fc.nat(5).map<ModelEvent>((attempt) => ({ t: 'send', attempt })));

function reduce(m: Model, e: ModelEvent): Model {
  if (e.t === 'send') {
    const a = m.attempts[e.attempt];
    if (!a || m.state !== 'Dispatched') return m;
    return { ...m, attempts: m.attempts.map((x, i) => (i === e.attempt ? { sent: true } : x)) };
  }
  const next = step(m.state, e);
  if (next === NO_CHANGE) return m;
  return { state: next, attempts: e.t === 'claim' ? [...m.attempts, { sent: false }] : m.attempts };
}

describe('state machine properties', () => {
  it('no transition leaves a terminal state', () => {
    fc.assert(
      fc.property(fc.array(event, { maxLength: 30 }), (events) => {
        let s: CommandState = 'Queued';
        for (const e of events) {
          const wasTerminal = isTerminal(s);
          const next = step(s, e);
          if (wasTerminal) expect(next).toBe(NO_CHANGE);
          if (next !== NO_CHANGE) s = next;
          if (wasTerminal) expect(isTerminal(s)).toBe(true);
        }
      }),
    );
  });

  it('every event on every terminal state is no_change', () => {
    fc.assert(
      fc.property(fc.constantFrom(...STATES.filter(isTerminal)), event, (s, e) => {
        expect(step(s, e)).toBe(NO_CHANGE);
      }),
    );
  });

  it('Indeterminate is never followed by Queued, Dispatched or Expired', () => {
    fc.assert(
      fc.property(fc.array(event, { maxLength: 30 }), (events) => {
        let s: CommandState = 'Queued';
        let seenIndeterminate = false;
        for (const e of events) {
          const next = step(s, e);
          if (next !== NO_CHANGE) s = next;
          if (seenIndeterminate) expect(['Queued', 'Dispatched', 'Expired']).not.toContain(s);
          seenIndeterminate = seenIndeterminate || s === 'Indeterminate';
        }
      }),
    );
  });

  it('no transition targets Queued', () => {
    fc.assert(
      fc.property(state, event, (s, e) => {
        expect(step(s, e)).not.toBe('Queued');
      }),
    );
  });

  it('over random sequences at most one attempt exists and is sent', () => {
    fc.assert(
      fc.property(fc.array(modelEvent, { maxLength: 40 }), (events) => {
        let m: Model = { state: 'Queued', attempts: [] };
        for (const e of events) {
          m = reduce(m, e);
          expect(m.attempts.filter((a) => a.sent).length).toBeLessThanOrEqual(1);
          expect(m.attempts.length).toBeLessThanOrEqual(1);
        }
      }),
    );
  });
});
