import type {
  ReservationEnforcement,
  ReservationLifecycle,
  ReservationRepository,
  ReservationState,
  ReservationTx,
  StoredReservation,
} from '@csms/domain-reservations';
import { commandTx } from './command-repository.js';
import { withTransaction, type Pool, type Queryable } from './db.js';
import { readCapacityFacts, readReservationCapability } from './station-capability-repository.js';
import { optimisticConflicts } from './telemetry.js';

interface Row {
  id: string;
  request_idempotency_key: string;
  station_id: string;
  driver_id: string;
  driver_group_token: string;
  wire_reservation_id: number;
  lifecycle: ReservationLifecycle;
  enforcement: ReservationEnforcement;
  expires_at: Date;
  availability_basis: 'live' | 'last_known';
  availability_observed_at: Date | null;
  last_charger_status: string | null;
  consumed_session_id: string | null;
  row_version: number;
  created_at: Date;
  updated_at: Date;
}

const COLUMNS = `id, request_idempotency_key, station_id, driver_id, driver_group_token, wire_reservation_id, lifecycle, enforcement,
  expires_at, availability_basis, availability_observed_at, last_charger_status, consumed_session_id, row_version, created_at, updated_at`;

function toReservation(r: Row): StoredReservation {
  return {
    id: r.id,
    requestIdempotencyKey: r.request_idempotency_key,
    stationId: r.station_id,
    driverId: r.driver_id,
    driverGroupToken: r.driver_group_token,
    wireReservationId: r.wire_reservation_id,
    state: { lifecycle: r.lifecycle, enforcement: r.enforcement },
    expiresAt: r.expires_at.toISOString(),
    availabilityBasis: r.availability_basis,
    availabilityObservedAt: r.availability_observed_at?.toISOString() ?? null,
    lastChargerStatus: r.last_charger_status,
    consumedSessionId: r.consumed_session_id,
    rowVersion: r.row_version,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

/** The reservation statements on the caller's connection, so a service can combine them with others in one transaction. */
export function reservationTx(q: Queryable): ReservationTx {
  const byKey = async (key: string): Promise<StoredReservation | null> => {
    const { rows } = await q.query<Row>(`SELECT ${COLUMNS} FROM operation.reservation WHERE request_idempotency_key = $1`, [key]);
    return rows[0] ? toReservation(rows[0]) : null;
  };
  return {
    async lockDriverForReservations(driverId) {
      // An advisory lock, released at COMMIT or ROLLBACK. Only creation takes it, before the station lock (ADR 0009 D14).
      await q.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`reservation-driver:${driverId}`]);
    },

    async lockStationForReservations(stationId) {
      // The short per-station row lock of rule L1, taken first in every reservation transaction (ADR 0009 D14).
      // A new query: lockStation() is not used or changed.
      const { rowCount } = await q.query('SELECT 1 FROM station.station WHERE station_id = $1 FOR UPDATE', [stationId]);
      return (rowCount ?? 0) > 0;
    },

    async insertReservation(r, now) {
      const { rows } = await q.query<Row>(
        `INSERT INTO operation.reservation
           (request_idempotency_key, station_id, driver_id, driver_group_token, expires_at, availability_basis, availability_observed_at,
            created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5::timestamptz, $6, $7::timestamptz, $8::timestamptz, $8::timestamptz)
         ON CONFLICT ON CONSTRAINT reservation_idempotency_key DO NOTHING
         RETURNING ${COLUMNS}`,
        [r.requestIdempotencyKey, r.stationId, r.driverId, r.driverGroupToken, r.expiresAt, r.availabilityBasis, r.availabilityObservedAt, now],
      );
      if (rows[0]) return { reservation: toReservation(rows[0]), created: true };
      const existing = await byKey(r.requestIdempotencyKey);
      if (!existing) throw new Error('Reservation vanished after an idempotent insert conflict');
      return { reservation: existing, created: false };
    },

    async findById(id) {
      const { rows } = await q.query<Row>(`SELECT ${COLUMNS} FROM operation.reservation WHERE id = $1`, [id]);
      return rows[0] ? toReservation(rows[0]) : null;
    },

    findByIdempotencyKey: byKey,

    async listForStation(stationId) {
      const { rows } = await q.query<Row>(`SELECT ${COLUMNS} FROM operation.reservation WHERE station_id = $1 ORDER BY created_at DESC, id`, [stationId]);
      return rows.map(toReservation);
    },

    async listOpenForDriver(driverId) {
      // Not finished: Active, or Cancelled while the charger may still hold it. Cancelled and Rejected are finished.
      const { rows } = await q.query<Row>(
        `SELECT ${COLUMNS} FROM operation.reservation
          WHERE driver_id = $1 AND lifecycle IN ('Active', 'Cancelled')
            AND NOT (lifecycle = 'Cancelled' AND enforcement IN ('Cancelled', 'Rejected'))
          ORDER BY created_at DESC, id`,
        [driverId],
      );
      return rows.map(toReservation);
    },

    async listOpenForStation(stationId) {
      const { rows } = await q.query<Row>(
        `SELECT ${COLUMNS} FROM operation.reservation
          WHERE station_id = $1 AND lifecycle IN ('Active', 'Cancelled')
            AND NOT (lifecycle = 'Cancelled' AND enforcement IN ('Cancelled', 'Rejected'))
          ORDER BY created_at DESC, id`,
        [stationId],
      );
      return rows.map(toReservation);
    },

    async list(filter, limit) {
      const { rows } = await q.query<Row>(
        `SELECT ${COLUMNS} FROM operation.reservation
          WHERE ($1::text IS NULL OR station_id = $1) AND ($2::uuid IS NULL OR driver_id = $2::uuid) AND ($3::text IS NULL OR lifecycle = $3)
          ORDER BY created_at DESC, id LIMIT $4`,
        [filter.stationId ?? null, filter.driverId ?? null, filter.lifecycle ?? null, limit],
      );
      return rows.map(toReservation);
    },

    async readStationFacts(stationId) {
      const facts = await readCapacityFacts(q, stationId);
      if (!facts) return null;
      const capability = await readReservationCapability(q, stationId);
      const conn = await q.query<{ connected: boolean }>(
        'SELECT connected_connection_id IS NOT NULL AS connected FROM station.station WHERE station_id = $1',
        [stationId],
      );
      return {
        protocolVersion: facts.protocolVersion,
        connected: conn.rows[0]?.connected ?? false,
        connectors: facts.connectors,
        evseConnectors: facts.evseConnectors,
        occupiedSlotIds: facts.occupiedSlotIds,
        inventoryObservedAt: facts.observedAt,
        capability: { support: capability.support, enabled: capability.enabled },
        capabilityObservedAt: capability.observedAt,
      };
    },

    async enqueueOperation(reservationId, operation, now) {
      const { rows } = await q.query<{ station_id: string; expires_at: Date }>(
        'SELECT station_id, expires_at FROM operation.reservation WHERE id = $1',
        [reservationId],
      );
      const r = rows[0];
      if (!r) throw new Error(`Reservation ${reservationId} not found`);
      const { command, created } = await commandTx(q).insertCommand(
        {
          requestIdempotencyKey: `${operation === 'ReserveNow' ? 'reserve' : 'cancel'}:${reservationId}`,
          stationId: r.station_id,
          commandType: operation,
          connectorId: null,
          evseId: null,
          sessionId: null,
          remoteStartId: null,
          idTagHash: null,
          idTagHint: null,
          // Nothing secret travels with the command: the claim reads the group token from the reservation.
          dispatchPayload: {},
          // There is no point in sending an operation for a reservation the charger would already have dropped.
          expiresAt: r.expires_at.toISOString(),
          reservationId,
        },
        now,
      );
      return { commandId: command.id, created };
    },

    async consume(id, sessionId, next: ReservationState, expectedRowVersion, now) {
      const { rowCount } = await q.query(
        `UPDATE operation.reservation
            SET lifecycle = $2, enforcement = $3, consumed_session_id = $4, row_version = row_version + 1, updated_at = $6::timestamptz
          WHERE id = $1 AND row_version = $5`,
        [id, next.lifecycle, next.enforcement, sessionId, expectedRowVersion, now],
      );
      if (!rowCount) optimisticConflicts.add(1, { type: 'reservation' });
      return (rowCount ?? 0) > 0;
    },

    async abandonReserveNow(reservationId, now) {
      // Only a command nobody claimed. Failed is terminal and scrubs the (empty) payload like every terminal state.
      await q.query(
        `UPDATE operation.remote_command
            SET state = 'Failed', dispatch_payload = '{}'::jsonb, row_version = row_version + 1, updated_at = $2::timestamptz
          WHERE reservation_id = $1 AND command_type = 'ReserveNow' AND state = 'Queued'`,
        [reservationId, now],
      );
    },

    async reserveNowWasClaimed(reservationId) {
      const { rowCount } = await q.query(
        `SELECT 1 FROM operation.command_attempt a JOIN operation.remote_command c ON c.id = a.command_id
          WHERE c.reservation_id = $1 AND c.command_type = 'ReserveNow' LIMIT 1`,
        [reservationId],
      );
      return (rowCount ?? 0) > 0;
    },

    async listDue(now, limit) {
      // The states `applyExpiry` still changes: an Active reservation, or a Cancelled one whose charger status is not closed.
      const { rows } = await q.query<Row>(
        `SELECT ${COLUMNS} FROM operation.reservation
          WHERE expires_at <= $1::timestamptz
            AND (lifecycle = 'Active' OR (lifecycle = 'Cancelled' AND enforcement NOT IN ('Cancelled', 'Rejected')))
          ORDER BY expires_at, id LIMIT $2`,
        [now, limit],
      );
      return rows.map(toReservation);
    },

    async setState(id, next: ReservationState, expectedRowVersion, now) {
      const { rowCount } = await q.query(
        `UPDATE operation.reservation SET lifecycle = $2, enforcement = $3, row_version = row_version + 1, updated_at = $5::timestamptz
          WHERE id = $1 AND row_version = $4`,
        [id, next.lifecycle, next.enforcement, expectedRowVersion, now],
      );
      if (!rowCount) optimisticConflicts.add(1, { type: 'reservation' });
      return (rowCount ?? 0) > 0;
    },
  };
}

/** PostgreSQL implementation of the reservation port (ADR 0009, rule P1). */
export class PgReservationRepository implements ReservationRepository {
  constructor(private readonly pool: Pool) {}
  withTransaction<T>(work: (tx: ReservationTx) => Promise<T>): Promise<T> {
    return withTransaction(this.pool, (q) => work(reservationTx(q)));
  }
}
