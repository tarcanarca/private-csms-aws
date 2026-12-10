/** Command state machine (ADR 0008). Pure: every function maps a state to the next state or `no_change`. */
import type { CommandOutcomeKind, CommandState } from '@csms/contracts';

export const NO_CHANGE = 'no_change' as const;
export type NoChange = typeof NO_CHANGE;
export type Transition = CommandState | NoChange;

export const TERMINAL_STATES: ReadonlySet<CommandState> = new Set<CommandState>(['Completed', 'Rejected', 'Failed', 'Expired']);

export function isTerminal(state: CommandState): boolean {
  return TERMINAL_STATES.has(state);
}

/** Queued -> Dispatched: claim with matching epoch and connection. */
export function applyClaim(state: CommandState): Transition {
  return state === 'Queued' ? 'Dispatched' : NO_CHANGE;
}

/**
 * Result of the CALL as seen by the gateway. Late `Accepted` or `Rejected` resolves `Indeterminate`.
 * Every other combination changes nothing: for `Completed` (reorder) the outcome is only evidence on the attempt.
 */
export function applyOutcome(state: CommandState, outcome: CommandOutcomeKind): Transition {
  if (state === 'Dispatched') {
    switch (outcome) {
      case 'Accepted':
        return 'Acknowledged';
      case 'Rejected':
        return 'Rejected';
      case 'CallError':
        return 'Failed';
      case 'Timeout':
      case 'ConnectionLost':
      case 'InvalidResponse':
        return 'Indeterminate';
    }
  }
  if (state === 'Indeterminate') {
    if (outcome === 'Accepted') return 'Acknowledged';
    if (outcome === 'Rejected') return 'Rejected';
  }
  return NO_CHANGE;
}

/** A matching charger observation (session started, or target session ended). */
export function applyObservation(state: CommandState): Transition {
  return state === 'Dispatched' || state === 'Acknowledged' || state === 'Indeterminate' ? 'Completed' : NO_CHANGE;
}

/** TTL sweep. */
export function applyExpiry(state: CommandState): Transition {
  return state === 'Queued' ? 'Expired' : NO_CHANGE;
}

/** Stale-dispatch sweep: claimed but no outcome within the threshold. */
export function applyStaleDispatch(state: CommandState): Transition {
  return state === 'Dispatched' ? 'Indeterminate' : NO_CHANGE;
}

/**
 * Match-window sweep: acknowledged or indeterminate, and no matching session observed within the window.
 * `Failed` is terminal: a later matching observation or Accepted evidence only records on the attempt (ADR 0008).
 */
export function applyMatchWindowElapsed(state: CommandState): Transition {
  return state === 'Acknowledged' || state === 'Indeterminate' ? 'Failed' : NO_CHANGE;
}

/**
 * Result of a ReserveNow or CancelReservation CALL (ADR 0009 D12). The charger's answer ends the command: there is no
 * charger observation to wait for, so `Accepted` is `Completed` and not `Acknowledged`, and the unmatched-observation
 * sweep has nothing to fail.
 * - Accepted: Completed. Rejected (any refusal status): Rejected. CALLERROR or not written: Failed.
 * - Timeout, connection lost or an invalid response: Indeterminate. A late `Accepted` or `Rejected` settles it.
 * Every other combination changes nothing: the outcome is only evidence on the attempt (a duplicate or reordered one).
 */
export function applyReservationOutcome(state: CommandState, outcome: CommandOutcomeKind): Transition {
  if (state === 'Dispatched') {
    switch (outcome) {
      case 'Accepted':
        return 'Completed';
      case 'Rejected':
        return 'Rejected';
      case 'CallError':
        return 'Failed';
      case 'Timeout':
      case 'ConnectionLost':
      case 'InvalidResponse':
        return 'Indeterminate';
    }
  }
  if (state === 'Indeterminate') {
    if (outcome === 'Accepted') return 'Completed';
    if (outcome === 'Rejected') return 'Rejected';
  }
  return NO_CHANGE;
}
