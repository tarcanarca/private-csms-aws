/**
 * Reservation state model (ADR 0009). Pure: every function maps a state to the next state or `NO_CHANGE`.
 *
 * Two dimensions are kept apart on purpose:
 * - `lifecycle` is what the operator asked for (Active, Consumed, Cancelled, Expired).
 * - `enforcement` is what the CSMS knows about the charger (Pending, Confirmed, Rejected, Unknown, CancelPending,
 *   Cancelled). A cancelled reservation can still be held by the charger, so it is not the same thing.
 * `Confirmed` is set only after the charger accepted `ReserveNow` (or later evidence proved it holds the reservation).
 */

export type ReservationLifecycle = 'Active' | 'Consumed' | 'Cancelled' | 'Expired';
export type ReservationEnforcement = 'Pending' | 'Confirmed' | 'Rejected' | 'Unknown' | 'CancelPending' | 'Cancelled';

export interface ReservationState {
  lifecycle: ReservationLifecycle;
  enforcement: ReservationEnforcement;
}

export const NO_CHANGE = 'no_change' as const;
export type NoChange = typeof NO_CHANGE;
export type Transition = ReservationState | NoChange;

export const INITIAL_STATE: ReservationState = { lifecycle: 'Active', enforcement: 'Pending' };

/** The `ReserveNow` and `CancelReservation` response statuses other than Accepted, shared by both OCPP versions. */
export const RESERVE_REFUSALS = ['Faulted', 'Occupied', 'Rejected', 'Unavailable'] as const;
export type ReserveRefusal = (typeof RESERVE_REFUSALS)[number];

/**
 * How one outbound `ReserveNow` or `CancelReservation` CALL ended, reduced to what the state machine needs.
 * - `Accepted`: the charger accepted.
 * - `Refused`: the charger answered with another status. It did not take (or keep) the reservation.
 * - `CallError`: the charger answered CALLERROR, or the gateway never wrote the frame. The request did not take effect.
 * - `Ambiguous`: timeout, connection lost after the write, or an invalid response. The charger may have acted.
 */
export type CallResult = 'Accepted' | 'Refused' | 'CallError' | 'Ambiguous';

const to = (lifecycle: ReservationLifecycle, enforcement: ReservationEnforcement): ReservationState => ({ lifecycle, enforcement });

export function isUnchanged(t: Transition): t is NoChange {
  return t === NO_CHANGE;
}

/**
 * Result of `ReserveNow`. Only a reservation that is still Active (or one being cancelled) reacts.
 * A late result resolves `Unknown`. Anything else is evidence on the attempt and changes nothing.
 */
export function applyReserveResult(s: ReservationState, result: CallResult): Transition {
  if (s.lifecycle === 'Active') {
    if (s.enforcement === 'Pending') {
      switch (result) {
        case 'Accepted':
          return to('Active', 'Confirmed');
        case 'Refused':
        case 'CallError':
          return to('Active', 'Rejected');
        case 'Ambiguous':
          return to('Active', 'Unknown');
      }
    }
    if (s.enforcement === 'Unknown') {
      if (result === 'Accepted') return to('Active', 'Confirmed');
      if (result === 'Refused' || result === 'CallError') return to('Active', 'Rejected');
    }
    return NO_CHANGE;
  }
  // Cancelled while the reserve CALL was in flight: if the charger never took the reservation there is nothing to cancel.
  if (s.lifecycle === 'Cancelled' && s.enforcement === 'CancelPending' && (result === 'Refused' || result === 'CallError')) {
    return to('Cancelled', 'Cancelled');
  }
  return NO_CHANGE;
}

export interface CancelDecision {
  next: Transition;
  /** True when a `CancelReservation` CALL has to follow because the charger may hold the reservation. */
  sendCancel: boolean;
}

/**
 * Operator cancellation. `mayHoldReservation` is true once a `ReserveNow` was claimed for dispatch, because from then on
 * the charger may hold it. A reservation that was never claimed is cancelled locally and no CALL is sent.
 * Only an Active reservation can be cancelled; a repeat is a no-op, which makes the operation idempotent.
 */
export function applyCancelRequest(s: ReservationState, mayHoldReservation: boolean): CancelDecision {
  if (s.lifecycle !== 'Active') return { next: NO_CHANGE, sendCancel: false };
  switch (s.enforcement) {
    case 'Rejected':
      return { next: to('Cancelled', 'Rejected'), sendCancel: false };
    case 'Pending':
      return mayHoldReservation
        ? { next: to('Cancelled', 'CancelPending'), sendCancel: true }
        : { next: to('Cancelled', 'Cancelled'), sendCancel: false };
    case 'Confirmed':
    case 'Unknown':
      return { next: to('Cancelled', 'CancelPending'), sendCancel: true };
    default:
      return { next: NO_CHANGE, sendCancel: false };
  }
}

/**
 * Result of `CancelReservation`.
 * - Accepted: the charger released it.
 * - Refused or CallError: the charger did not release it, so it is treated as still held until the original expiry.
 * - Ambiguous: unknown until the original expiry (or later evidence).
 * A late Accepted resolves an Unknown cancellation.
 */
export function applyCancelResult(s: ReservationState, result: CallResult): Transition {
  if (s.lifecycle !== 'Cancelled') return NO_CHANGE;
  if (s.enforcement === 'CancelPending') {
    switch (result) {
      case 'Accepted':
        return to('Cancelled', 'Cancelled');
      case 'Refused':
      case 'CallError':
        return to('Cancelled', 'Confirmed');
      case 'Ambiguous':
        return to('Cancelled', 'Unknown');
    }
  }
  if (s.enforcement === 'Unknown' && result === 'Accepted') return to('Cancelled', 'Cancelled');
  return NO_CHANGE;
}

/** What proved that the session used the reservation. */
export type ConsumptionEvidence = 'wireReservationId' | 'inferred';

export interface ConsumeDecision {
  next: Transition;
  /** True when the reservation was never dispatched, so the pending `ReserveNow` work must be abandoned. */
  abandonDispatch: boolean;
}

/**
 * A charging session that matches the reservation. Only an Active reservation that the charger may hold, or that is not
 * yet dispatched, can be consumed. A station that echoes the wire reservation id proves it held the reservation, which
 * resolves `Unknown` to `Confirmed`; an inferred match proves nothing about the charger, so enforcement stays as it was.
 */
export function applyConsumption(s: ReservationState, evidence: ConsumptionEvidence): ConsumeDecision {
  if (s.lifecycle !== 'Active') return { next: NO_CHANGE, abandonDispatch: false };
  switch (s.enforcement) {
    case 'Pending':
      return { next: to('Consumed', 'Cancelled'), abandonDispatch: true };
    case 'Confirmed':
      return { next: to('Consumed', 'Confirmed'), abandonDispatch: false };
    case 'Unknown':
      return { next: to('Consumed', evidence === 'wireReservationId' ? 'Confirmed' : 'Unknown'), abandonDispatch: false };
    default:
      return { next: NO_CHANGE, abandonDispatch: false };
  }
}

/**
 * The original expiry passed. This is the physical release boundary: the charger drops the reservation by itself.
 * An Active reservation becomes Expired. A cancelled one keeps its lifecycle and its charger status is closed.
 * A definitively rejected reservation keeps `Rejected`, which is more informative than `Cancelled`.
 */
export function applyExpiry(s: ReservationState, now: Date, expiresAt: Date): Transition {
  if (now.getTime() < expiresAt.getTime()) return NO_CHANGE;
  if (s.lifecycle === 'Active') return to('Expired', s.enforcement === 'Rejected' ? 'Rejected' : 'Cancelled');
  if (s.lifecycle === 'Cancelled' && s.enforcement !== 'Cancelled' && s.enforcement !== 'Rejected') return to('Cancelled', 'Cancelled');
  return NO_CHANGE;
}

/**
 * Whether the reservation still reserves one slot of the station and counts against the driver's one-reservation limit.
 * True while the charger may still hold it: pending dispatch, confirmed, unknown, cancel pending, or a cancellation the
 * charger refused or left unknown. False once it was refused, consumed, cancelled and released, or has expired.
 */
export function isConflictActive(s: ReservationState, now: Date, expiresAt: Date): boolean {
  if (now.getTime() >= expiresAt.getTime()) return false;
  switch (s.lifecycle) {
    case 'Active':
      return s.enforcement === 'Pending' || s.enforcement === 'Confirmed' || s.enforcement === 'Unknown';
    case 'Cancelled':
      return s.enforcement === 'CancelPending' || s.enforcement === 'Unknown' || s.enforcement === 'Confirmed';
    default:
      return false;
  }
}

/** An Active reservation can be matched to a session while it is not definitively rejected. */
export function isConsumable(s: ReservationState, now: Date, expiresAt: Date): boolean {
  return (
    s.lifecycle === 'Active' &&
    now.getTime() < expiresAt.getTime() &&
    (s.enforcement === 'Pending' || s.enforcement === 'Confirmed' || s.enforcement === 'Unknown')
  );
}

/** What the capacity and per-driver rules need of a stored reservation. */
export interface HoldCandidate {
  state: ReservationState;
  expiresAt: string;
}

/** How many of the reservations are conflict-active now: the `reservedCount` of `calculateCapacity`. */
export function countConflictActive(reservations: readonly HoldCandidate[], now: Date): number {
  return reservations.filter((r) => isConflictActive(r.state, now, new Date(r.expiresAt))).length;
}

export function hasConflictActive(reservations: readonly HoldCandidate[], now: Date): boolean {
  return countConflictActive(reservations, now) > 0;
}
