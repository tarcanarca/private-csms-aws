import type { CommandOutcomeKind, CommandState } from '@csms/contracts';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { applyReservationOutcome, isTerminal, NO_CHANGE } from './transitions.js';

const OUTCOMES: CommandOutcomeKind[] = ['Accepted', 'Rejected', 'CallError', 'Timeout', 'ConnectionLost', 'InvalidResponse'];
const STATES: CommandState[] = ['Queued', 'Dispatched', 'Acknowledged', 'Indeterminate', 'Completed', 'Rejected', 'Failed', 'Expired'];

// ADR 0009 D12: the charger's answer ends a ReserveNow or CancelReservation command.
describe('applyReservationOutcome', () => {
  it.each([
    ['Accepted', 'Completed'],
    ['Rejected', 'Rejected'],
    ['CallError', 'Failed'],
    ['Timeout', 'Indeterminate'],
    ['ConnectionLost', 'Indeterminate'],
    ['InvalidResponse', 'Indeterminate'],
  ] as const)('a Dispatched command with outcome %s becomes %s', (outcome, expected) => {
    expect(applyReservationOutcome('Dispatched', outcome)).toBe(expected);
  });
  it('a late Accepted or Rejected settles an Indeterminate command; another ambiguous result does not', () => {
    expect(applyReservationOutcome('Indeterminate', 'Accepted')).toBe('Completed');
    expect(applyReservationOutcome('Indeterminate', 'Rejected')).toBe('Rejected');
    for (const o of ['CallError', 'Timeout', 'ConnectionLost', 'InvalidResponse'] as const) {
      expect(applyReservationOutcome('Indeterminate', o)).toBe(NO_CHANGE);
    }
  });
  it('never changes a command that is Queued, Acknowledged or terminal: the outcome is only evidence', () => {
    for (const s of ['Queued', 'Acknowledged', 'Completed', 'Rejected', 'Failed', 'Expired'] as const) {
      for (const o of OUTCOMES) expect(applyReservationOutcome(s, o)).toBe(NO_CHANGE);
    }
  });
  it('is not the remote-command rule: Accepted does not wait for an observation', () => {
    expect(applyReservationOutcome('Dispatched', 'Accepted')).not.toBe('Acknowledged');
  });
  it('property: no outcome ever produces Acknowledged or Queued, and terminal states never move', () => {
    fc.assert(
      fc.property(fc.constantFrom(...STATES), fc.constantFrom(...OUTCOMES), (state, outcome) => {
        const next = applyReservationOutcome(state, outcome);
        if (next !== NO_CHANGE) {
          expect(['Acknowledged', 'Queued']).not.toContain(next);
          expect(isTerminal(state)).toBe(false);
        }
      }),
    );
  });
});
