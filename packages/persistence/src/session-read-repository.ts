import type { AnyConnectorStatus, ConnectorView, OcppVersion } from '@csms/contracts';
import type {
  MeterSample,
  SessionListFilter,
  SessionReadRepository,
  SessionState,
  StoredSession,
} from '@csms/domain-sessions';
import type { Pool } from './db.js';

interface Row {
  id: string;
  ocpp_version: OcppVersion;
  transaction_id: string;
  station_id: string;
  evse_id: number | null;
  connector_id: number | null;
  id_tag_hint: string | null;
  authorization_status: 'Accepted' | 'Invalid' | null;
  state: SessionState;
  started_at: Date;
  meter_start_wh: string | null;
  stopped_at: Date | null;
  meter_stop_wh: string | null;
  stop_reason: string | null;
  stream: { base_seq_no: number | null; next_seq_no: number | null; ended_seq_no: number | null } | null;
  reservation_id: string | null;
}

// id_tag_hash is deliberately not selected. One shape for both versions (ADR 0007 R1).
const COLUMNS = `id, ocpp_version, COALESCE(external_transaction_id, transaction_id::text) AS transaction_id, station_id,
  evse_id, CASE WHEN ocpp_version = '1.6' THEN connector_id ELSE evse_connector_id END AS connector_id,
  id_tag_hint, authorization_status, state, started_at, meter_start_wh, stopped_at, meter_stop_wh, stop_reason,
  csms_reservation_id AS reservation_id,
  (SELECT json_build_object('base_seq_no', ts.base_seq_no, 'next_seq_no', ts.next_seq_no, 'ended_seq_no', ts.ended_seq_no)
     FROM session.transaction_stream ts
    WHERE ts.station_id = charging_session.station_id AND ts.transaction_id = charging_session.external_transaction_id) AS stream`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toStored(r: Row): StoredSession {
  return {
    id: r.id,
    ocppVersion: r.ocpp_version,
    transactionId: r.transaction_id,
    stationId: r.station_id,
    evseId: r.evse_id,
    connectorId: r.connector_id,
    idTagHint: r.id_tag_hint,
    authorizationStatus: r.authorization_status,
    state: r.state,
    startedAt: r.started_at.toISOString(),
    meterStartWh: r.meter_start_wh === null ? null : Number(r.meter_start_wh),
    stop: r.stopped_at
      ? {
          stoppedAt: r.stopped_at.toISOString(),
          meterStopWh: r.meter_stop_wh === null ? null : Number(r.meter_stop_wh),
          reason: r.stop_reason,
        }
      : null,
    reservationId: r.reservation_id,
    stream:
      r.ocpp_version === '2.0.1' && r.stream
        ? { baseSeqNo: r.stream.base_seq_no, nextSeqNo: r.stream.next_seq_no, endedSeqNo: r.stream.ended_seq_no }
        : null,
  };
}

export class PgSessionReadRepository implements SessionReadRepository {
  constructor(private readonly pool: Pool) {}

  async listSessions(f: SessionListFilter): Promise<StoredSession[]> {
    const { rows } = await this.pool.query<Row>(
      // Keyset on (started_at DESC, id ASC), the order of index charging_session_started.
      `SELECT ${COLUMNS} FROM session.charging_session
        WHERE ($1::timestamptz IS NULL OR started_at < $1 OR (started_at = $1 AND id > $2::uuid))
          AND ($3::text IS NULL OR station_id = $3)
          AND ($4::text IS NULL OR state = $4)
        ORDER BY started_at DESC, id ASC LIMIT $5`,
      [f.before?.startedAt ?? null, f.before?.id ?? null, f.stationId ?? null, f.state ?? null, f.limit],
    );
    return rows.map(toStored);
  }

  async getSession(id: string): Promise<StoredSession | null> {
    if (!UUID.test(id)) return null;
    const { rows } = await this.pool.query<Row>(`SELECT ${COLUMNS} FROM session.charging_session WHERE id = $1`, [id]);
    return rows[0] ? toStored(rows[0]) : null;
  }

  async listMeterSamples(sessionId: string): Promise<MeterSample[]> {
    const { rows } = await this.pool.query<{
      sampled_at: Date;
      measurand: string;
      phase: string | null;
      location: string | null;
      unit: string | null;
      context: string | null;
      format: string | null;
      value: string;
      value_numeric: string | null;
      fingerprint: string;
    }>(
      `SELECT sampled_at, measurand, phase, location, unit, context, format, value, value_numeric, fingerprint
         FROM session.meter_value WHERE session_id = $1 ORDER BY sampled_at, id`,
      [sessionId],
    );
    return rows.map((r) => ({
      sampledAt: r.sampled_at.toISOString(),
      measurand: r.measurand,
      phase: r.phase,
      location: r.location,
      unit: r.unit,
      context: r.context,
      format: r.format,
      value: r.value,
      valueNumeric: r.value_numeric === null ? null : Number(r.value_numeric),
      fingerprint: r.fingerprint,
    }));
  }

  async listTransactionSeqNos(stationId: string, transactionId: string, fromSeqNo: number, toSeqNo: number): Promise<number[]> {
    const { rows } = await this.pool.query<{ seq_no: number }>(
      `SELECT seq_no FROM session.transaction_event
        WHERE station_id = $1 AND transaction_id = $2 AND seq_no >= $3 AND seq_no < $4 ORDER BY seq_no`,
      [stationId, transactionId, fromSeqNo, toSeqNo],
    );
    return rows.map((r) => r.seq_no);
  }

  async listConnectors(stationId: string): Promise<ConnectorView[] | null> {
    const exists = await this.pool.query('SELECT 1 FROM station.station WHERE station_id = $1', [stationId]);
    if (!exists.rowCount) return null;
    // 1.6 connectors and 2.0.1 EVSE connectors in one list (ADR 0007 T5b). No mapping between them (F4).
    const { rows } = await this.pool.query<{
      ocpp_version: OcppVersion;
      evse_id: number | null;
      connector_id: number;
      status: AnyConnectorStatus | null;
      error_code: string | null;
      info: string | null;
      vendor_error_code: string | null;
      status_at: Date | null;
    }>(
      `SELECT '1.6' AS ocpp_version, NULL::int AS evse_id, connector_id, status, error_code, info, vendor_error_code, status_at
         FROM station.connector WHERE station_id = $1
       UNION ALL
       SELECT '2.0.1', evse_id, connector_id, status, NULL, NULL, NULL, status_at
         FROM station.evse_connector WHERE station_id = $1
       ORDER BY 1, 2 NULLS FIRST, 3`,
      [stationId],
    );
    return rows.map((r) => ({
      ocppVersion: r.ocpp_version,
      evseId: r.evse_id,
      connectorId: r.connector_id,
      status: r.status,
      errorCode: r.error_code,
      info: r.info,
      vendorErrorCode: r.vendor_error_code,
      statusAt: r.status_at?.toISOString() ?? null,
    }));
  }
}
