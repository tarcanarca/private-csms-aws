import type { DetectedCondition, IncidentDetectionRepository } from '@csms/domain-incidents';
import type { Pool } from './db.js';

/**
 * Read-only queries behind the incident detectors (ADR 0010 D8, D9). They select; they never update, so reconciliation cannot
 * change a session, command or reservation. Each runs once per detector run. Details hold ids, counters and timestamps, never a
 * tag or a token.
 */
export class PgIncidentDetectionRepository implements IncidentDetectionRepository {
  constructor(private readonly pool: Pick<Pool, 'query'>) {}

  async offlineStations(seenBefore: string): Promise<DetectedCondition[]> {
    const { rows } = await this.pool.query<{ station_id: string; last_seen_at: Date }>(
      `SELECT station_id, last_seen_at FROM station.station
        WHERE registration_status = 'Accepted' AND last_seen_at < $1::timestamptz`,
      [seenBefore],
    );
    return rows.map((r) => ({ subject: r.station_id, stationId: r.station_id, details: { lastSeenAt: r.last_seen_at.toISOString() } }));
  }

  async faultedConnectors(): Promise<DetectedCondition[]> {
    const [v16, v201] = await Promise.all([
      this.pool.query<{ station_id: string; connector_id: number; status: string | null; error_code: string | null }>(
        `SELECT station_id, connector_id, status, error_code FROM station.connector
          WHERE status = 'Faulted' OR (error_code IS NOT NULL AND error_code <> 'NoError')`,
      ),
      // 2.0.1 reports the connector status only; the fault detail would come with NotifyEvent, which is not supported (ADR 0010 D10).
      this.pool.query<{ station_id: string; evse_id: number; connector_id: number }>(
        `SELECT station_id, evse_id, connector_id FROM station.evse_connector WHERE status = 'Faulted'`,
      ),
    ]);
    return [
      ...v16.rows.map((r) => ({
        subject: `${r.station_id}/connector/${r.connector_id}`,
        stationId: r.station_id,
        details: { ocppVersion: '1.6', connectorId: r.connector_id, status: r.status, errorCode: r.error_code },
      })),
      ...v201.rows.map((r) => ({
        subject: `${r.station_id}/evse/${r.evse_id}/${r.connector_id}`,
        stationId: r.station_id,
        details: { ocppVersion: '2.0.1', evseId: r.evse_id, connectorId: r.connector_id, status: 'Faulted' },
      })),
    ];
  }

  async staleSessions(inactiveBefore: string): Promise<DetectedCondition[]> {
    // Last activity: the session row, the newest meter sample (its charger-side time, which has an index) and, for 2.0.1, the
    // newest stored TransactionEvent (received time). A station with a wrong clock can hide staleness; see ADR 0010.
    const { rows } = await this.pool.query<{ id: string; station_id: string; ocpp_version: string; last_event_at: Date }>(
      `SELECT id, station_id, ocpp_version, last_event_at FROM (
         SELECT cs.id, cs.station_id, cs.ocpp_version,
                GREATEST(cs.started_at, cs.updated_at,
                         COALESCE((SELECT max(mv.sampled_at) FROM session.meter_value mv WHERE mv.session_id = cs.id), '-infinity'),
                         COALESCE((SELECT max(te.received_at) FROM session.transaction_event te
                                    WHERE te.station_id = cs.station_id AND te.transaction_id = cs.external_transaction_id), '-infinity')
                ) AS last_event_at
           FROM session.charging_session cs WHERE cs.state = 'Active'
       ) s WHERE last_event_at < $1::timestamptz`,
      [inactiveBefore],
    );
    return rows.map((r) => ({
      subject: r.id,
      stationId: r.station_id,
      details: { sessionId: r.id, ocppVersion: r.ocpp_version, lastEventAt: r.last_event_at.toISOString() },
    }));
  }

  async incompleteSessions(endedBefore: string): Promise<DetectedCondition[]> {
    // Same rule as `completenessOf` (packages/domain/sessions): Ended stored, not applied because an earlier seqNo is missing.
    const { rows } = await this.pool.query<{
      station_id: string;
      transaction_id: string;
      session_id: string | null;
      next_seq_no: number | null;
      ended_seq_no: number;
      ended_received_at: Date;
    }>(
      `SELECT ts.station_id, ts.transaction_id, ts.session_id, ts.next_seq_no, ts.ended_seq_no, te.received_at AS ended_received_at
         FROM session.transaction_stream ts
         JOIN session.transaction_event te
           ON te.station_id = ts.station_id AND te.transaction_id = ts.transaction_id AND te.seq_no = ts.ended_seq_no
        WHERE ts.ended_seq_no IS NOT NULL AND (ts.next_seq_no IS NULL OR ts.next_seq_no <= ts.ended_seq_no)
          AND te.received_at < $1::timestamptz`,
      [endedBefore],
    );
    return rows.map((r) => ({
      subject: `${r.station_id}/${r.transaction_id}`,
      stationId: r.station_id,
      details: {
        transactionId: r.transaction_id,
        sessionId: r.session_id,
        nextSeqNo: r.next_seq_no,
        endedSeqNo: r.ended_seq_no,
        endedReceivedAt: r.ended_received_at.toISOString(),
      },
    }));
  }

  async indeterminateCommands(): Promise<DetectedCondition[]> {
    const { rows } = await this.pool.query<{ id: string; station_id: string; command_type: string; updated_at: Date }>(
      `SELECT id, station_id, command_type, updated_at FROM operation.remote_command WHERE state = 'Indeterminate'`,
    );
    return rows.map((r) => ({
      subject: r.id,
      stationId: r.station_id,
      details: { commandId: r.id, commandType: r.command_type, since: r.updated_at.toISOString() },
    }));
  }

  async unknownReservations(unknownBefore: string): Promise<DetectedCondition[]> {
    const { rows } = await this.pool.query<{ id: string; station_id: string; lifecycle: string; updated_at: Date }>(
      `SELECT id, station_id, lifecycle, updated_at FROM operation.reservation
        WHERE enforcement = 'Unknown' AND updated_at < $1::timestamptz`,
      [unknownBefore],
    );
    return rows.map((r) => ({
      subject: r.id,
      stationId: r.station_id,
      details: { reservationId: r.id, lifecycle: r.lifecycle, since: r.updated_at.toISOString() },
    }));
  }
}
