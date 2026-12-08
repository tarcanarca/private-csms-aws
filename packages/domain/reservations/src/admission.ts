/** Admission of a new reservation (ADR 0009). Pure; the caller supplies facts read under the per-station lock. */
import type { Capacity } from './capacity.js';
import type { ReservationTimings } from './timing.js';

/**
 * What the last capability probe found. `enabled` is null where the protocol has no such flag (OCPP 1.6).
 * Offline admission uses the last known snapshot, however old.
 */
export interface CapabilitySnapshot {
  support: 'Supported' | 'Unsupported' | 'Unknown';
  enabled: boolean | null;
}

export type AdmissionRefusal =
  | 'invalid_expiry'
  | 'driver_inactive'
  | 'driver_has_reservation'
  | 'capability_unknown'
  | 'not_supported'
  | 'no_inventory'
  | 'no_capacity';

export interface AdmissionInput {
  now: Date;
  expiresAt: Date;
  timings: Pick<ReservationTimings, 'expiryMinSeconds' | 'expiryMaxSeconds'>;
  driverActive: boolean;
  /** The driver already has a conflict-active reservation (at any station). */
  driverHasConflictActive: boolean;
  capability: CapabilitySnapshot;
  capacity: Capacity;
}

export type Admission = { admitted: true } | { admitted: false; refusal: AdmissionRefusal };

/** First failing rule wins, in a fixed order, so the same facts always give the same answer. */
export function evaluateAdmission(i: AdmissionInput): Admission {
  const refuse = (refusal: AdmissionRefusal): Admission => ({ admitted: false, refusal });
  const ms = i.expiresAt.getTime() - i.now.getTime();
  if (Number.isNaN(ms) || ms < i.timings.expiryMinSeconds * 1000 || ms > i.timings.expiryMaxSeconds * 1000) {
    return refuse('invalid_expiry');
  }
  if (!i.driverActive) return refuse('driver_inactive');
  if (i.driverHasConflictActive) return refuse('driver_has_reservation');
  if (i.capability.support === 'Unknown') return refuse('capability_unknown');
  if (i.capability.support === 'Unsupported' || i.capability.enabled === false) return refuse('not_supported');
  if (i.capacity.usable === 0) return refuse(i.capacity.discovered === 0 ? 'no_inventory' : 'no_capacity');
  if (i.capacity.remaining < 1) return refuse('no_capacity');
  return { admitted: true };
}
