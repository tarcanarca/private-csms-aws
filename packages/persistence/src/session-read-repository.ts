import type { ConnectorStatus, ConnectorView } from '@csms/contracts';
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
  transaction_id: number;
  station_id: string;
  connector_id: number;
  id_tag_hint: string;
  authorization_status: 'Accepted' | 'Invalid';
  state: SessionState;
  started_at: Date;
  meter_start_wh: string;
  stopped_at: Date | null;
  meter_stop_wh: string | null;
  stop_reason: string | null;
}

// id_tag_hash is deliberately not selected.
const COLUMNS = `id, transaction_id, station_id, connector_id, id_tag_hint, authorization_status, state,
  started_at, meter_start_wh, stopped_at, meter_stop_wh, stop_reason`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toStored(r: Row): StoredSession {
  return {
    id: r.id,
    transactionId: r.transaction_id,
    stationId: r.station_id,
    connectorId: r.connector_id,
    idTagHint: r.id_tag_hint,
    authorizationStatus: r.authorization_status,
    state: r.state,
    startedAt: r.started_at.toISOString(),
    meterStartWh: Number(r.meter_start_wh),
    stop:
      r.stopped_at && r.meter_stop_wh !== null
        ? { stoppedAt: r.stopped_at.toISOString(), meterStopWh: Number(r.meter_stop_wh), reason: r.stop_reason }
        : null,
  };
}

export class PgSessionReadRepository implements SessionReadRepository {
  constructor(private readonly pool: Pool) {}

  async listSessions(f: SessionListFilter): Promise<StoredSession[]> {
    const { rows } = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM session.charging_session
        WHERE ($1::int IS NULL OR transaction_id < $1)
          AND ($2::text IS NULL OR station_id = $2)
          AND ($3::text IS NULL OR state = $3)
        ORDER BY transaction_id DESC LIMIT $4`,
      [f.beforeTransactionId ?? null, f.stationId ?? null, f.state ?? null, f.limit],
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

  async listConnectors(stationId: string): Promise<ConnectorView[] | null> {
    const exists = await this.pool.query('SELECT 1 FROM station.station WHERE station_id = $1', [stationId]);
    if (!exists.rowCount) return null;
    const { rows } = await this.pool.query<{
      connector_id: number;
      status: ConnectorStatus | null;
      error_code: string | null;
      info: string | null;
      vendor_error_code: string | null;
      status_at: Date | null;
    }>(
      `SELECT connector_id, status, error_code, info, vendor_error_code, status_at
         FROM station.connector WHERE station_id = $1 ORDER BY connector_id`,
      [stationId],
    );
    return rows.map((r) => ({
      connectorId: r.connector_id,
      status: r.status,
      errorCode: r.error_code,
      info: r.info,
      vendorErrorCode: r.vendor_error_code,
      statusAt: r.status_at?.toISOString() ?? null,
    }));
  }
}
