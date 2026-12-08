/**
 * Matching a started charging session to a reservation (ADR 0009). Pure; the caller runs it inside the session's
 * transaction under the station lock and applies the answer in the same transaction.
 *
 * Order: resolve the driver (token, else one authorization on the same connection), then use the wire reservation id
 * when the station sent one, else infer the driver's single reservation at the station. Ambiguity never guesses.
 */
import { isConsumable, type ConsumptionEvidence, type ReservationState } from './state.js';

/** A successful Authorize remembered for a tokenless OCPP 2.0.1 `TransactionEvent Started` on the same connection. */
export interface AuthorizationEvidence {
  id: string;
  driverId: string;
  expiresAt: string;
  consumedAt: string | null;
  /** Set when the connection closed. */
  invalidatedAt: string | null;
}

export type EvidencePick =
  | { kind: 'unique'; evidence: AuthorizationEvidence }
  | { kind: 'none' }
  | { kind: 'ambiguous' };

/** Exactly one unconsumed, valid, unexpired authorization is usable. Two or more are never resolved by guessing. */
export function pickAuthorizationEvidence(candidates: readonly AuthorizationEvidence[], now: Date): EvidencePick {
  const live = candidates.filter(
    (e) => e.consumedAt === null && e.invalidatedAt === null && now.getTime() < new Date(e.expiresAt).getTime(),
  );
  if (live.length === 0) return { kind: 'none' };
  if (live.length > 1) return { kind: 'ambiguous' };
  return { kind: 'unique', evidence: live[0]! };
}

export type DriverResolution =
  | { kind: 'resolved'; driverId: string; source: 'token' }
  | { kind: 'resolved'; driverId: string; source: 'authorization'; evidenceId: string }
  | { kind: 'unresolved'; reason: 'no_evidence' | 'ambiguous_authorization' };

/** `tokenDriverId` is the driver of the RFID in the start message, when it carried one that resolved to a driver. */
export function resolveDriver(tokenDriverId: string | null, evidence: EvidencePick): DriverResolution {
  if (tokenDriverId !== null) return { kind: 'resolved', driverId: tokenDriverId, source: 'token' };
  if (evidence.kind === 'unique') {
    return { kind: 'resolved', driverId: evidence.evidence.driverId, source: 'authorization', evidenceId: evidence.evidence.id };
  }
  return { kind: 'unresolved', reason: evidence.kind === 'ambiguous' ? 'ambiguous_authorization' : 'no_evidence' };
}

export interface ReservationCandidate {
  id: string;
  driverId: string;
  /** The integer the station knows the reservation by. Unique per station. */
  wireReservationId: number;
  state: ReservationState;
  expiresAt: string;
}

export type NoMatchReason =
  | 'driver_unknown'
  | 'unknown_reservation_id'
  | 'driver_mismatch'
  | 'not_consumable'
  | 'no_reservation'
  | 'ambiguous';

export type ReservationMatch =
  | { kind: 'consume'; reservationId: string; evidence: ConsumptionEvidence }
  | { kind: 'none'; reason: NoMatchReason };

export interface MatchInput {
  now: Date;
  /** Null when no driver could be resolved. */
  driverId: string | null;
  /** The reservation id the station reported in the start message. */
  wireReservationId: number | null;
  /** The station's reservations. Terminal ones may be included; they are filtered by state. */
  reservations: readonly ReservationCandidate[];
}

export function matchReservation(i: MatchInput): ReservationMatch {
  const none = (reason: NoMatchReason): ReservationMatch => ({ kind: 'none', reason });
  const consumable = (r: ReservationCandidate) => isConsumable(r.state, i.now, new Date(r.expiresAt));

  if (i.wireReservationId !== null) {
    const r = i.reservations.find((x) => x.wireReservationId === i.wireReservationId);
    if (!r) return none('unknown_reservation_id');
    if (i.driverId === null) return none('driver_unknown');
    if (r.driverId !== i.driverId) return none('driver_mismatch');
    if (!consumable(r)) return none('not_consumable');
    return { kind: 'consume', reservationId: r.id, evidence: 'wireReservationId' };
  }

  if (i.driverId === null) return none('driver_unknown');
  const own = i.reservations.filter((r) => r.driverId === i.driverId && consumable(r));
  if (own.length === 0) return none('no_reservation');
  if (own.length > 1) return none('ambiguous');
  return { kind: 'consume', reservationId: own[0]!.id, evidence: 'inferred' };
}
