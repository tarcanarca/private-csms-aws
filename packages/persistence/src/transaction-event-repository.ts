import type { AuthorizationStatus } from '@csms/contracts';
import type {
  MeterSample,
  NewSession201,
  NewTransactionEvent,
  Session201,
  StoredTransactionEvent,
  StreamState,
  TransactionEventData,
  TransactionEventRepository,
  TransactionEventTx,
} from '@csms/domain-sessions';
import { commandObservations } from './command-repository.js';
import { reservationObservations } from './reservation-observations.js';
import { withTransaction, type Pool, type Queryable } from './db.js';
import { insertMeterSamples } from './meter-samples.js';
import { appendOutbox } from './session-repository.js';

interface Session201Row {
  id: string;
  external_transaction_id: string;
  station_id: string;
  evse_id: number | null;
  evse_connector_id: number | null;
  authorization_status: AuthorizationStatus | null;
  started_at: Date;
  meter_start_wh: string | null;
}
const SESSION_201_COLUMNS = `id, external_transaction_id, station_id, evse_id, evse_connector_id, authorization_status, started_at, meter_start_wh`;

function toSession201(r: Session201Row): Session201 {
  return {
    id: r.id,
    transactionId: r.external_transaction_id,
    stationId: r.station_id,
    evseId: r.evse_id,
    connectorId: r.evse_connector_id,
    authorizationStatus: r.authorization_status,
    startedAt: r.started_at.toISOString(),
    meterStartWh: r.meter_start_wh === null ? null : Number(r.meter_start_wh),
  };
}

/** Exported so the inbound repository can offer the same operations inside its own transaction (ADR 0007 T11). */
export function transactionEventTx(q: Queryable): TransactionEventTx {
  const commands = commandObservations(q);
  const reservations = reservationObservations(q);
  return {
    observeSessionStarted: (o, window, now) => commands.observeSessionStarted(o, window, now),
    observeSessionEnded: (o, now) => commands.observeSessionEnded(o, now),
    lockStationForSessionStart: (stationId) => reservations.lockStationForSessionStart(stationId),
    observeReservationStart: (o) => reservations.observeReservationStart(o),
    async lockStream(stationId, transactionId): Promise<StreamState> {
      await q.query(
        `INSERT INTO session.transaction_stream (station_id, transaction_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [stationId, transactionId],
      );
      const { rows } = await q.query<{ base_seq_no: number | null; next_seq_no: number | null; ended_seq_no: number | null; session_id: string | null }>(
        `SELECT base_seq_no, next_seq_no, ended_seq_no, session_id FROM session.transaction_stream
          WHERE station_id = $1 AND transaction_id = $2 FOR UPDATE`,
        [stationId, transactionId],
      );
      const r = rows[0]!;
      return { baseSeqNo: r.base_seq_no, nextSeqNo: r.next_seq_no, endedSeqNo: r.ended_seq_no, sessionId: r.session_id };
    },
    async findEventHash(stationId, transactionId, seqNo) {
      const { rows } = await q.query<{ payload_hash: string }>(
        `SELECT payload_hash FROM session.transaction_event WHERE station_id = $1 AND transaction_id = $2 AND seq_no = $3`,
        [stationId, transactionId, seqNo],
      );
      return rows[0]?.payload_hash ?? null;
    },
    async insertEvent(e: NewTransactionEvent) {
      await q.query(
        `INSERT INTO session.transaction_event
           (station_id, transaction_id, seq_no, event_type, trigger_reason, occurred_at, payload, payload_hash, received_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [e.stationId, e.transactionId, e.data.seqNo, e.data.eventType, e.data.triggerReason, e.data.timestamp, JSON.stringify(e.data), e.payloadHash, e.receivedAt],
      );
    },
    async listUnappliedEvents(stationId, transactionId): Promise<StoredTransactionEvent[]> {
      const { rows } = await q.query<{ seq_no: number; payload: TransactionEventData }>(
        `SELECT seq_no, payload FROM session.transaction_event
          WHERE station_id = $1 AND transaction_id = $2 AND applied_at IS NULL ORDER BY seq_no`,
        [stationId, transactionId],
      );
      return rows.map((r) => ({ seqNo: r.seq_no, data: r.payload, applied: false }));
    },
    async markApplied(stationId, transactionId, seqNos) {
      if (seqNos.length === 0) return;
      await q.query(
        `UPDATE session.transaction_event SET applied_at = now()
          WHERE station_id = $1 AND transaction_id = $2 AND seq_no = ANY($3::int[])`,
        [stationId, transactionId, seqNos],
      );
    },
    async updateStream(stationId, transactionId, s: StreamState) {
      await q.query(
        `UPDATE session.transaction_stream
            SET base_seq_no = $3, next_seq_no = $4, ended_seq_no = $5, session_id = $6, updated_at = now()
          WHERE station_id = $1 AND transaction_id = $2`,
        [stationId, transactionId, s.baseSeqNo, s.nextSeqNo, s.endedSeqNo, s.sessionId],
      );
    },
    async createSession201(s: NewSession201): Promise<Session201> {
      // transaction_id is set to NULL explicitly: its column default serves the 1.6 sequence (migration 0006).
      const { rows } = await q.query<Session201Row>(
        `INSERT INTO session.charging_session
           (ocpp_version, transaction_id, connector_id, external_transaction_id, station_id, evse_id, evse_connector_id,
            id_tag_hash, id_tag_hint, authorization_status, started_at, meter_start_wh, reservation_id, charging_state,
            start_connection_id, start_ocpp_message_id, received_at)
         VALUES ('2.0.1', NULL, NULL, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         RETURNING ${SESSION_201_COLUMNS}`,
        [
          s.transactionId, s.stationId, s.evseId, s.connectorId, s.idTagHash, s.idTagHint, s.authorizationStatus,
          s.startedAt, s.meterStartWh, s.reservationId, s.chargingState, s.startConnectionId, s.startOcppMessageId, s.receivedAt,
        ],
      );
      return toSession201(rows[0]!);
    },
    async getSession201(sessionId) {
      const { rows } = await q.query<Session201Row>(
        `SELECT ${SESSION_201_COLUMNS} FROM session.charging_session WHERE id = $1 AND ocpp_version = '2.0.1'`,
        [sessionId],
      );
      return rows[0] ? toSession201(rows[0]) : null;
    },
    async setChargingState(sessionId, chargingState) {
      await q.query(`UPDATE session.charging_session SET charging_state = $2, updated_at = now() WHERE id = $1`, [sessionId, chargingState]);
    },
    insertMeterSamples: (sessionId: string, samples: readonly MeterSample[]) => insertMeterSamples(q, sessionId, samples),
    async completeSession201(sessionId, stop) {
      const { rowCount } = await q.query(
        `UPDATE session.charging_session
            SET state = 'Completed', stopped_at = $2, meter_stop_wh = $3, stop_reason = $4,
                row_version = row_version + 1, updated_at = now()
          WHERE id = $1 AND state = 'Active'`,
        [sessionId, stop.stoppedAt, stop.meterStopWh, stop.reason],
      );
      return rowCount === 1;
    },
    appendOutbox: (e) => appendOutbox(q, e),
  };
}

export class PgTransactionEventRepository implements TransactionEventRepository {
  constructor(private readonly pool: Pool) {}
  withTransaction<T>(work: (tx: TransactionEventTx) => Promise<T>): Promise<T> {
    return withTransaction(this.pool, (q) => work(transactionEventTx(q)));
  }
}
