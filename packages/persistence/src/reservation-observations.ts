import {
  applyConsumption,
  matchReservation,
  NO_CHANGE,
  pickAuthorizationEvidence,
  resolveDriver,
  type ReservationCandidate,
} from '@csms/domain-reservations';
import type { ReservationObservations } from '@csms/domain-sessions';
import { authorizationEvidenceTx } from './authorization-evidence-repository.js';
import type { Queryable } from './db.js';
import { reservationTx } from './reservation-repository.js';

/** Reasons that are an ordinary start, not something to look into. */
const ORDINARY = new Set(['no_reservation', 'driver_unknown', 'no_evidence']);

/**
 * Consumption of a reservation by a session that just started, on the session's own connection (ADR 0009 D13).
 *
 * Order, all in the caller's transaction and under the station lock it took first:
 * 1. Resolve the driver: the accepted token's driver, else the one unconsumed `Authorize` of this connection. Two or more
 *    candidates resolve nothing. Evidence that identified the driver is consumed, whether or not a reservation matched.
 * 2. Match the station's reservations (`matchReservation`): the wire reservation id when the station sent one, else the
 *    driver's single usable reservation. Ambiguity consumes nothing.
 * 3. Consume with an optimistic version. If the reservation changed in the meantime nothing is consumed and the session
 *    stands. A failed match never rejects a valid session.
 * The reservation's `ReserveNow` is abandoned first when it was never sent, so the row order is command, then reservation.
 */
export function reservationObservations(q: Queryable): ReservationObservations {
  const reservations = reservationTx(q);
  const evidence = authorizationEvidenceTx(q);
  return {
    async lockStationForSessionStart(stationId) {
      await reservations.lockStationForReservations(stationId);
    },

    async observeReservationStart(o) {
      const now = new Date(o.observedAt);
      let driverId = o.driverId;
      let evidenceId: string | null = null;
      let unresolved: string | null = null;

      if (driverId === null && o.evidenceConnectionId !== null) {
        const open = await evidence.listOpen(o.stationId, o.evidenceConnectionId, o.observedAt);
        const resolved = resolveDriver(null, pickAuthorizationEvidence(open, now));
        if (resolved.kind === 'resolved' && resolved.source === 'authorization') {
          driverId = resolved.driverId;
          evidenceId = resolved.evidenceId;
        } else if (resolved.kind === 'unresolved') {
          unresolved = resolved.reason;
        }
      }
      if (driverId !== null) await q.query('UPDATE session.charging_session SET driver_id = $2 WHERE id = $1', [o.sessionId, driverId]);
      // The authorization identified the driver for exactly one start, whatever the reservation does next.
      if (evidenceId !== null) await evidence.consume(evidenceId, o.sessionId, o.observedAt);

      const open = await reservations.listOpenForStation(o.stationId);
      const candidates: ReservationCandidate[] = open.map((r) => ({
        id: r.id, driverId: r.driverId, wireReservationId: r.wireReservationId, state: r.state, expiresAt: r.expiresAt,
      }));
      const match = matchReservation({ now, driverId, wireReservationId: o.wireReservationId, reservations: candidates });
      if (match.kind === 'none') {
        const reason = unresolved !== null && match.reason === 'driver_unknown' ? unresolved : match.reason;
        return { outcome: 'none', reason, anomaly: !ORDINARY.has(reason) || (o.wireReservationId !== null && reason === 'driver_unknown') };
      }

      const r = open.find((x) => x.id === match.reservationId)!;
      const decision = applyConsumption(r.state, match.evidence);
      if (decision.next === NO_CHANGE) return { outcome: 'none', reason: 'not_consumable', anomaly: true };
      if (decision.abandonDispatch) await reservations.abandonReserveNow(r.id, o.observedAt);
      const consumed = await reservations.consume(r.id, o.sessionId, decision.next, r.rowVersion, o.observedAt);
      if (!consumed) return { outcome: 'none', reason: 'concurrent_change', anomaly: true };
      await q.query('UPDATE session.charging_session SET csms_reservation_id = $2 WHERE id = $1', [o.sessionId, r.id]);
      return { outcome: 'consumed', reservationId: r.id, evidence: match.evidence };
    },
  };
}
