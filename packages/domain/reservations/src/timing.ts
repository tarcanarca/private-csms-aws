/**
 * Reservation timings. The values are deployment assumptions (ADR 0009), not product rules: Control reads them from the
 * environment and falls back to these defaults. Milliseconds unless the name says seconds.
 */
export interface ReservationTimings {
  expiryMinSeconds: number;
  expiryMaxSeconds: number;
  /** How long a successful Authorize stays usable as evidence for a tokenless OCPP 2.0.1 `Started`. */
  authorizationCorrelationMs: number;
}

export const DEFAULT_RESERVATION_TIMINGS: ReservationTimings = {
  expiryMinSeconds: 300,
  expiryMaxSeconds: 86_400,
  authorizationCorrelationMs: 300_000,
};
