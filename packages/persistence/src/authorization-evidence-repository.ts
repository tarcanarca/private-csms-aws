import type {
  AuthorizationEvidenceRepository,
  NewAuthorizationEvidence,
  StoredAuthorizationEvidence,
} from '@csms/domain-access';
import type { Pool, Queryable } from './db.js';

interface Row {
  id: string;
  station_id: string;
  connection_id: string;
  ocpp_message_id: string;
  driver_id: string;
  driver_group_token: string;
  authorized_at: Date;
  expires_at: Date;
  consumed_at: Date | null;
  consumed_session_id: string | null;
  invalidated_at: Date | null;
}

const COLUMNS = `id, station_id, connection_id, ocpp_message_id, driver_id, driver_group_token, authorized_at, expires_at,
  consumed_at, consumed_session_id, invalidated_at`;

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

function toEvidence(r: Row): StoredAuthorizationEvidence {
  return {
    id: r.id,
    stationId: r.station_id,
    connectionId: r.connection_id,
    ocppMessageId: r.ocpp_message_id,
    driverId: r.driver_id,
    driverGroupToken: r.driver_group_token,
    authorizedAt: r.authorized_at.toISOString(),
    expiresAt: r.expires_at.toISOString(),
    consumedAt: iso(r.consumed_at),
    consumedSessionId: r.consumed_session_id,
    invalidatedAt: iso(r.invalidated_at),
  };
}

/**
 * The authorization-evidence statements on the caller's connection, so a session start can consume evidence in its own
 * transaction (ADR 0009 D13). Every statement is atomic on its own.
 */
export function authorizationEvidenceTx(q: Queryable): AuthorizationEvidenceRepository {
  return {
    async record(e: NewAuthorizationEvidence) {
      const inserted = await q.query<Row>(
        `INSERT INTO access.authorization_evidence
           (station_id, connection_id, ocpp_message_id, driver_id, driver_group_token, authorized_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz)
         ON CONFLICT ON CONSTRAINT authorization_evidence_key DO NOTHING
         RETURNING ${COLUMNS}`,
        [e.stationId, e.connectionId, e.ocppMessageId, e.driverId, e.driverGroupToken, e.authorizedAt, e.expiresAt],
      );
      if (inserted.rows[0]) return { evidence: toEvidence(inserted.rows[0]), created: true };
      // A resend: return the row stored first, unchanged (its window is not extended).
      const { rows } = await q.query<Row>(
        `SELECT ${COLUMNS} FROM access.authorization_evidence
          WHERE station_id = $1 AND connection_id = $2 AND ocpp_message_id = $3`,
        [e.stationId, e.connectionId, e.ocppMessageId],
      );
      if (!rows[0]) throw new Error('Authorization evidence vanished after an idempotent insert conflict');
      return { evidence: toEvidence(rows[0]), created: false };
    },

    async listOpen(stationId, connectionId, now) {
      const { rows } = await q.query<Row>(
        `SELECT ${COLUMNS} FROM access.authorization_evidence
          WHERE station_id = $1 AND connection_id = $2 AND consumed_at IS NULL AND invalidated_at IS NULL
            AND expires_at > $3::timestamptz
          ORDER BY authorized_at, id`,
        [stationId, connectionId, now],
      );
      return rows.map(toEvidence);
    },

    async consume(id, sessionId, now) {
      const { rowCount } = await q.query(
        `UPDATE access.authorization_evidence SET consumed_at = $3::timestamptz, consumed_session_id = $2
          WHERE id = $1 AND consumed_at IS NULL AND invalidated_at IS NULL AND expires_at > $3::timestamptz`,
        [id, sessionId, now],
      );
      return (rowCount ?? 0) > 0;
    },

    async invalidateForConnection(stationId, connectionId, now) {
      const { rowCount } = await q.query(
        `UPDATE access.authorization_evidence SET invalidated_at = $3::timestamptz
          WHERE station_id = $1 AND connection_id = $2 AND consumed_at IS NULL AND invalidated_at IS NULL`,
        [stationId, connectionId, now],
      );
      return rowCount ?? 0;
    },
  };
}

/** PostgreSQL implementation on the pool (ADR 0009 D7). */
export class PgAuthorizationEvidenceRepository implements AuthorizationEvidenceRepository {
  private readonly tx: AuthorizationEvidenceRepository;
  constructor(pool: Pool) {
    this.tx = authorizationEvidenceTx(pool);
  }
  record(e: NewAuthorizationEvidence) {
    return this.tx.record(e);
  }
  listOpen(stationId: string, connectionId: string, now: string) {
    return this.tx.listOpen(stationId, connectionId, now);
  }
  consume(id: string, sessionId: string, now: string) {
    return this.tx.consume(id, sessionId, now);
  }
  invalidateForConnection(stationId: string, connectionId: string, now: string) {
    return this.tx.invalidateForConnection(stationId, connectionId, now);
  }
}
