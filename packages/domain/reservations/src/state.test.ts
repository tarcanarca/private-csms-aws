import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  applyCancelRequest,
  applyCancelResult,
  applyConsumption,
  applyExpiry,
  applyReserveResult,
  countConflictActive,
  hasConflictActive,
  INITIAL_STATE,
  isConflictActive,
  isConsumable,
  NO_CHANGE,
  type CallResult,
  type ReservationEnforcement,
  type ReservationLifecycle,
  type ReservationState,
  type Transition,
} from './state.js';

const T0 = new Date('2027-01-01T10:00:00Z');
const BEFORE = new Date('2027-01-01T10:30:00Z');
const EXPIRY = new Date('2027-01-01T11:00:00Z');
const AFTER = new Date('2027-01-01T11:00:01Z');

const s = (lifecycle: ReservationLifecycle, enforcement: ReservationEnforcement): ReservationState => ({ lifecycle, enforcement });

const LIFECYCLES: ReservationLifecycle[] = ['Active', 'Consumed', 'Cancelled', 'Expired'];
const ENFORCEMENTS: ReservationEnforcement[] = ['Pending', 'Confirmed', 'Rejected', 'Unknown', 'CancelPending', 'Cancelled'];
const RESULTS: CallResult[] = ['Accepted', 'Refused', 'CallError', 'Ambiguous'];
const anyState = fc.record({ lifecycle: fc.constantFrom(...LIFECYCLES), enforcement: fc.constantFrom(...ENFORCEMENTS) });
const anyResult = fc.constantFrom(...RESULTS);

const next = (t: Transition, fallback: ReservationState): ReservationState => (t === NO_CHANGE ? fallback : t);

describe('ReserveNow result', () => {
  it('starts Active and Pending', () => {
    expect(INITIAL_STATE).toEqual(s('Active', 'Pending'));
  });
  it.each([
    ['Accepted', s('Active', 'Confirmed')],
    ['Refused', s('Active', 'Rejected')],
    ['CallError', s('Active', 'Rejected')],
    ['Ambiguous', s('Active', 'Unknown')],
  ] as const)('Pending + %s', (result, expected) => {
    expect(applyReserveResult(INITIAL_STATE, result)).toEqual(expected);
  });
  it('a late answer resolves Unknown, but another ambiguous one does not', () => {
    const unknown = s('Active', 'Unknown');
    expect(applyReserveResult(unknown, 'Accepted')).toEqual(s('Active', 'Confirmed'));
    expect(applyReserveResult(unknown, 'Refused')).toEqual(s('Active', 'Rejected'));
    expect(applyReserveResult(unknown, 'CallError')).toEqual(s('Active', 'Rejected'));
    expect(applyReserveResult(unknown, 'Ambiguous')).toBe(NO_CHANGE);
  });
  it('a duplicate or late answer never moves Confirmed or Rejected', () => {
    for (const result of RESULTS) {
      expect(applyReserveResult(s('Active', 'Confirmed'), result)).toBe(NO_CHANGE);
      expect(applyReserveResult(s('Active', 'Rejected'), result)).toBe(NO_CHANGE);
    }
  });
  it('ReserveNow refused while a cancellation is pending closes the cancellation (nothing was held)', () => {
    const cancelling = s('Cancelled', 'CancelPending');
    expect(applyReserveResult(cancelling, 'Refused')).toEqual(s('Cancelled', 'Cancelled'));
    expect(applyReserveResult(cancelling, 'CallError')).toEqual(s('Cancelled', 'Cancelled'));
    expect(applyReserveResult(cancelling, 'Accepted')).toBe(NO_CHANGE);
    expect(applyReserveResult(cancelling, 'Ambiguous')).toBe(NO_CHANGE);
  });
  it('a result never changes a consumed or expired reservation', () => {
    for (const lifecycle of ['Consumed', 'Expired'] as const) {
      for (const e of ENFORCEMENTS) for (const r of RESULTS) expect(applyReserveResult(s(lifecycle, e), r)).toBe(NO_CHANGE);
    }
  });
});

describe('cancellation request', () => {
  it('cancels locally and sends nothing when no ReserveNow was claimed', () => {
    expect(applyCancelRequest(INITIAL_STATE, false)).toEqual({ next: s('Cancelled', 'Cancelled'), sendCancel: false });
  });
  it('sends one CancelReservation when the charger may hold the reservation', () => {
    expect(applyCancelRequest(INITIAL_STATE, true)).toEqual({ next: s('Cancelled', 'CancelPending'), sendCancel: true });
    expect(applyCancelRequest(s('Active', 'Confirmed'), true)).toEqual({ next: s('Cancelled', 'CancelPending'), sendCancel: true });
    expect(applyCancelRequest(s('Active', 'Unknown'), true)).toEqual({ next: s('Cancelled', 'CancelPending'), sendCancel: true });
  });
  it('cancelling a rejected reservation keeps Rejected and sends nothing', () => {
    expect(applyCancelRequest(s('Active', 'Rejected'), true)).toEqual({ next: s('Cancelled', 'Rejected'), sendCancel: false });
  });
  it('is idempotent: only an Active reservation can be cancelled', () => {
    for (const lifecycle of ['Consumed', 'Cancelled', 'Expired'] as const) {
      for (const e of ENFORCEMENTS) expect(applyCancelRequest(s(lifecycle, e), true)).toEqual({ next: NO_CHANGE, sendCancel: false });
    }
  });
});

describe('CancelReservation result', () => {
  const cancelling = s('Cancelled', 'CancelPending');
  it('Accepted releases the charger; refusal and call error keep it held; ambiguity is unknown', () => {
    expect(applyCancelResult(cancelling, 'Accepted')).toEqual(s('Cancelled', 'Cancelled'));
    expect(applyCancelResult(cancelling, 'Refused')).toEqual(s('Cancelled', 'Confirmed'));
    expect(applyCancelResult(cancelling, 'CallError')).toEqual(s('Cancelled', 'Confirmed'));
    expect(applyCancelResult(cancelling, 'Ambiguous')).toEqual(s('Cancelled', 'Unknown'));
  });
  it('a late Accepted resolves an unknown cancellation; other late results do not', () => {
    const unknown = s('Cancelled', 'Unknown');
    expect(applyCancelResult(unknown, 'Accepted')).toEqual(s('Cancelled', 'Cancelled'));
    expect(applyCancelResult(unknown, 'Refused')).toBe(NO_CHANGE);
    expect(applyCancelResult(unknown, 'Ambiguous')).toBe(NO_CHANGE);
  });
  it('a duplicate result after the cancellation was settled changes nothing', () => {
    for (const settled of [s('Cancelled', 'Cancelled'), s('Cancelled', 'Confirmed')]) {
      for (const r of RESULTS) expect(applyCancelResult(settled, r)).toBe(NO_CHANGE);
    }
  });
  it('ignores a state that is not being cancelled', () => {
    for (const lifecycle of ['Active', 'Consumed', 'Expired'] as const) {
      for (const e of ENFORCEMENTS) for (const r of RESULTS) expect(applyCancelResult(s(lifecycle, e), r)).toBe(NO_CHANGE);
    }
  });
});

describe('consumption by a session', () => {
  it('consumes a confirmed reservation', () => {
    expect(applyConsumption(s('Active', 'Confirmed'), 'inferred')).toEqual({ next: s('Consumed', 'Confirmed'), abandonDispatch: false });
  });
  it('consuming a pending reservation abandons the ReserveNow that was never dispatched', () => {
    expect(applyConsumption(INITIAL_STATE, 'inferred')).toEqual({ next: s('Consumed', 'Cancelled'), abandonDispatch: true });
  });
  it('the echoed wire id proves the charger held an unknown reservation; an inferred match does not', () => {
    const unknown = s('Active', 'Unknown');
    expect(applyConsumption(unknown, 'wireReservationId').next).toEqual(s('Consumed', 'Confirmed'));
    expect(applyConsumption(unknown, 'inferred').next).toEqual(s('Consumed', 'Unknown'));
  });
  it('cannot consume a rejected, cancelled, consumed or expired reservation', () => {
    expect(applyConsumption(s('Active', 'Rejected'), 'inferred').next).toBe(NO_CHANGE);
    for (const lifecycle of ['Consumed', 'Cancelled', 'Expired'] as const) {
      for (const e of ENFORCEMENTS) expect(applyConsumption(s(lifecycle, e), 'wireReservationId').next).toBe(NO_CHANGE);
    }
  });
});

describe('expiry', () => {
  it('does nothing before the expiry time and acts at it', () => {
    expect(applyExpiry(s('Active', 'Confirmed'), BEFORE, EXPIRY)).toBe(NO_CHANGE);
    expect(applyExpiry(s('Active', 'Confirmed'), EXPIRY, EXPIRY)).toEqual(s('Expired', 'Cancelled'));
  });
  it('closes charger enforcement of a cancelled reservation at the original expiry', () => {
    for (const e of ['CancelPending', 'Unknown', 'Confirmed'] as const) {
      expect(applyExpiry(s('Cancelled', e), AFTER, EXPIRY)).toEqual(s('Cancelled', 'Cancelled'));
    }
  });
  it('keeps Rejected and never touches a consumed reservation', () => {
    expect(applyExpiry(s('Active', 'Rejected'), AFTER, EXPIRY)).toEqual(s('Expired', 'Rejected'));
    expect(applyExpiry(s('Cancelled', 'Rejected'), AFTER, EXPIRY)).toBe(NO_CHANGE);
    expect(applyExpiry(s('Consumed', 'Confirmed'), AFTER, EXPIRY)).toBe(NO_CHANGE);
  });
  it('is idempotent', () => {
    for (const state of [s('Active', 'Pending'), s('Cancelled', 'CancelPending')]) {
      const once = next(applyExpiry(state, AFTER, EXPIRY), state);
      expect(applyExpiry(once, AFTER, EXPIRY)).toBe(NO_CHANGE);
    }
  });
});

describe('conflict-active (holds a slot and the driver limit)', () => {
  it.each([
    [s('Active', 'Pending'), true],
    [s('Active', 'Confirmed'), true],
    [s('Active', 'Unknown'), true],
    [s('Active', 'Rejected'), false],
    [s('Cancelled', 'CancelPending'), true],
    [s('Cancelled', 'Unknown'), true],
    [s('Cancelled', 'Confirmed'), true],
    [s('Cancelled', 'Cancelled'), false],
    [s('Cancelled', 'Rejected'), false],
    [s('Consumed', 'Confirmed'), false],
    [s('Expired', 'Cancelled'), false],
  ] as const)('%j before expiry is %s', (state, expected) => {
    expect(isConflictActive(state, BEFORE, EXPIRY)).toBe(expected);
  });
  it('is false from the expiry instant on, whatever the state', () => {
    for (const lifecycle of LIFECYCLES) for (const e of ENFORCEMENTS) expect(isConflictActive(s(lifecycle, e), EXPIRY, EXPIRY)).toBe(false);
  });
  it('a consumable reservation is a conflict-active Active one', () => {
    for (const lifecycle of LIFECYCLES) {
      for (const e of ENFORCEMENTS) {
        const state = s(lifecycle, e);
        expect(isConsumable(state, BEFORE, EXPIRY)).toBe(lifecycle === 'Active' && isConflictActive(state, BEFORE, EXPIRY));
      }
    }
  });
});

describe('properties', () => {
  const lifecycleRank: Record<ReservationLifecycle, number> = { Active: 0, Cancelled: 1, Consumed: 2, Expired: 2 };

  it('the lifecycle never returns to Active, and Consumed and Expired are final', () => {
    fc.assert(
      fc.property(anyState, anyResult, anyResult, fc.boolean(), (state, r1, r2, mayHold) => {
        const steps: Transition[] = [
          applyReserveResult(state, r1),
          applyCancelResult(state, r2),
          applyCancelRequest(state, mayHold).next,
          applyConsumption(state, 'inferred').next,
          applyExpiry(state, AFTER, EXPIRY),
        ];
        for (const t of steps) {
          if (t === NO_CHANGE) continue;
          expect(lifecycleRank[t.lifecycle]).toBeGreaterThanOrEqual(lifecycleRank[state.lifecycle]);
          if (state.lifecycle === 'Consumed' || state.lifecycle === 'Expired') expect(t.lifecycle).toBe(state.lifecycle);
        }
      }),
    );
  });

  it('a duplicate result changes nothing: applying it twice equals applying it once', () => {
    fc.assert(
      fc.property(anyState, anyResult, (state, result) => {
        for (const apply of [applyReserveResult, applyCancelResult]) {
          const once = next(apply(state, result), state);
          const twice = next(apply(once, result), once);
          // A repeat may still resolve Unknown once (ambiguous -> late answer), but the same answer twice is stable.
          expect(twice).toEqual(once);
        }
      }),
    );
  });

  it('a terminal-for-capacity state never starts holding a slot again', () => {
    fc.assert(
      fc.property(anyState, anyResult, anyResult, fc.boolean(), (state, r1, r2, mayHold) => {
        if (isConflictActive(state, BEFORE, EXPIRY)) return;
        for (const t of [
          applyReserveResult(state, r1),
          applyCancelResult(state, r2),
          applyCancelRequest(state, mayHold).next,
          applyConsumption(state, 'wireReservationId').next,
        ]) {
          if (t !== NO_CHANGE) expect(isConflictActive(t, BEFORE, EXPIRY)).toBe(false);
        }
      }),
    );
  });

  it('expiry always releases the slot', () => {
    fc.assert(
      fc.property(anyState, (state) => {
        const after = next(applyExpiry(state, AFTER, EXPIRY), state);
        expect(isConflictActive(after, AFTER, EXPIRY)).toBe(false);
      }),
    );
    expect(T0.getTime()).toBeLessThan(EXPIRY.getTime());
  });
});

describe('counting conflict-active reservations', () => {
  const at = (state: ReservationState, expiresAt = EXPIRY.toISOString()) => ({ state, expiresAt });
  it('counts only those that still hold a slot at the given time', () => {
    const rs = [
      at(s('Active', 'Pending')),
      at(s('Active', 'Confirmed')),
      at(s('Active', 'Rejected')),
      at(s('Cancelled', 'CancelPending')),
      at(s('Cancelled', 'Cancelled')),
      at(s('Consumed', 'Confirmed')),
      at(s('Active', 'Pending'), '2027-01-01T10:10:00Z'), // already past its own expiry at BEFORE
    ];
    expect(countConflictActive(rs, BEFORE)).toBe(3);
    expect(hasConflictActive(rs, BEFORE)).toBe(true);
    expect(countConflictActive(rs, AFTER)).toBe(0);
    expect(hasConflictActive([], BEFORE)).toBe(false);
  });
});
