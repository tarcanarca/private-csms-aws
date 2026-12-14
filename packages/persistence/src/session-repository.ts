import type { AuthorizationStatus } from '@csms/contracts';
import type {
  NewSession,
  OutboxEvent,
  SessionNaturalKey,
  SessionRecord,
  SessionRepository,
  SessionState,
  SessionTx,
} from '@csms/domain-sessions';
import { commandObservations } from './command-repository.js';
import { reservationObservations } from './reservation-observations.js';
import { withTransaction, type Pool, type Queryable } from './db.js';
import { currentTraceparent } from '@csms/observability';

export interface SessionRow {
  id: string;
  transaction_id: number;
  station_id: string;
  connector_id: number;
  id_tag_hash: string;
  id_tag_hint: string;
  authorization_status: AuthorizationStatus;
  started_at: Date;
  meter_start_wh: string; // bigint arrives as text
  reservation_id: number | null;
  state: SessionState;
  row_version: number;
  start_connection_id: string;
  start_ocpp_message_id: string;
  received_at: Date;
}

export const SESSION_COLUMNS = `id, transaction_id, station_id, connector_id, id_tag_hash, id_tag_hint,
  authorization_status, started_at, meter_start_wh, reservation_id, state, row_version,
  start_connection_id, start_ocpp_message_id, received_at`;

export function toSessionRecord(r: SessionRow): SessionRecord {
  return {
    id: r.id,
    transactionId: r.transaction_id,
    stationId: r.station_id,
    connectorId: r.connector_id,
    idTagHash: r.id_tag_hash,
    idTagHint: r.id_tag_hint,
    authorizationStatus: r.authorization_status,
    startedAt: r.started_at.toISOString(),
    meterStartWh: Number(r.meter_start_wh),
    reservationId: r.reservation_id,
    state: r.state,
    rowVersion: r.row_version,
    startConnectionId: r.start_connection_id,
    startOcppMessageId: r.start_ocpp_message_id,
    receivedAt: r.received_at.toISOString(),
  };
}

export async function appendOutbox(q: Queryable, e: OutboxEvent): Promise<void> {
  await q.query(
    `INSERT INTO messaging.outbox_event (aggregate_type, aggregate_id, event_type, payload, traceparent)
     VALUES ($1, $2, $3, $4, $5)`,
    [e.aggregateType, e.aggregateId, e.eventType, JSON.stringify(e.payload), currentTraceparent()],
  );
}

export function sessionTx(q: Queryable): SessionTx {
  return {
    observeSessionStarted: (o, window, now) => commandObservations(q).observeSessionStarted(o, window, now),
    lockStationForSessionStart: (stationId) => reservationObservations(q).lockStationForSessionStart(stationId),
    observeReservationStart: (o) => reservationObservations(q).observeReservationStart(o),
    async ensureConnector(stationId, connectorId) {
      await q.query(
        `INSERT INTO station.connector (station_id, connector_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [stationId, connectorId],
      );
    },
    async insertSessionIfAbsent(s: NewSession) {
      const { rows } = await q.query<SessionRow>(
        `INSERT INTO session.charging_session
           (station_id, connector_id, id_tag_hash, id_tag_hint, authorization_status, started_at,
            meter_start_wh, reservation_id, start_connection_id, start_ocpp_message_id, received_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT ON CONSTRAINT charging_session_natural_key DO NOTHING
         RETURNING ${SESSION_COLUMNS}`,
        [
          s.stationId, s.connectorId, s.idTagHash, s.idTagHint, s.authorizationStatus, s.startedAt,
          s.meterStartWh, s.reservationId, s.startConnectionId, s.startOcppMessageId, s.receivedAt,
        ],
      );
      return rows[0] ? toSessionRecord(rows[0]) : null;
    },
    async findByNaturalKey(k: SessionNaturalKey) {
      const { rows } = await q.query<SessionRow>(
        `SELECT ${SESSION_COLUMNS} FROM session.charging_session
          WHERE station_id = $1 AND connector_id = $2 AND id_tag_hash = $3
            AND started_at = $4 AND meter_start_wh = $5`,
        [k.stationId, k.connectorId, k.idTagHash, k.startedAt, k.meterStartWh],
      );
      return rows[0] ? toSessionRecord(rows[0]) : null;
    },
    appendOutbox: (e) => appendOutbox(q, e),
  };
}

export class PgSessionRepository implements SessionRepository {
  constructor(private readonly pool: Pool) {}

  withTransaction<T>(work: (tx: SessionTx) => Promise<T>): Promise<T> {
    return withTransaction(this.pool, (q) => work(sessionTx(q)));
  }
}
