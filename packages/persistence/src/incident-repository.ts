import {
  INCIDENT_CATALOG,
  type IncidentDetails,
  type IncidentListFilter,
  type IncidentRepository,
  type IncidentSeverity,
  type IncidentState,
  type IncidentType,
  type IncidentUpdate,
  type NewIncident,
  type OpenIncidentCount,
  type StoredIncident,
} from '@csms/domain-incidents';
import type { Pool } from './db.js';
import { optimisticConflicts } from './telemetry.js';

interface IncidentRow {
  id: string;
  type: IncidentType;
  severity: IncidentSeverity;
  subject: string;
  station_id: string | null;
  state: IncidentState;
  summary: string;
  details: IncidentDetails;
  detected_at: Date;
  last_seen_at: Date;
  acknowledged_at: Date | null;
  acknowledged_by: string | null;
  resolved_at: Date | null;
  resolved_by: string | null;
  resolution: string | null;
  row_version: number;
}

const COLUMNS = `id, type, severity, subject, station_id, state, summary, details, detected_at, last_seen_at,
  acknowledged_at, acknowledged_by, resolved_at, resolved_by, resolution, row_version`;

function toIncident(r: IncidentRow): StoredIncident {
  return {
    id: r.id,
    type: r.type,
    severity: r.severity,
    subject: r.subject,
    stationId: r.station_id,
    state: r.state,
    summary: r.summary,
    details: r.details,
    detectedAt: r.detected_at.toISOString(),
    lastSeenAt: r.last_seen_at.toISOString(),
    acknowledgedAt: r.acknowledged_at?.toISOString() ?? null,
    acknowledgedBy: r.acknowledged_by,
    resolvedAt: r.resolved_at?.toISOString() ?? null,
    resolvedBy: r.resolved_by,
    resolution: r.resolution,
    rowVersion: r.row_version,
  };
}

/** PostgreSQL implementation of the incident port (rule P1). Optimistic row-version updates (rule L2); the unique index does the dedupe. */
export class PgIncidentRepository implements IncidentRepository {
  constructor(private readonly pool: Pick<Pool, 'query'>) {}

  async openOrTouch(n: NewIncident, now: string): Promise<{ incident: StoredIncident; created: boolean }> {
    const info = INCIDENT_CATALOG[n.type];
    // `xmax = 0` is true only for a row this statement inserted (an updated row carries the updater's xid).
    const { rows } = await this.pool.query<IncidentRow & { inserted: boolean }>(
      `INSERT INTO operation.incident (type, severity, subject, station_id, summary, details, detected_at, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::timestamptz, $7::timestamptz)
       ON CONFLICT (type, subject) WHERE state <> 'Resolved'
       DO UPDATE SET last_seen_at = GREATEST(operation.incident.last_seen_at, EXCLUDED.last_seen_at), details = EXCLUDED.details,
                     updated_at = now()
       RETURNING ${COLUMNS}, (xmax = 0) AS inserted`,
      [n.type, info.severity, n.subject, n.stationId, info.summary, JSON.stringify(n.details), now],
    );
    const row = rows[0]!;
    return { incident: toIncident(row), created: row.inserted };
  }

  async resolveUntouched(type: IncidentType, runStartedAt: string, now: string, by: string, reason: string): Promise<StoredIncident[]> {
    const { rows } = await this.pool.query<IncidentRow>(
      `UPDATE operation.incident
          SET state = 'Resolved', resolved_at = $3::timestamptz, resolved_by = $4, resolution = $5,
              row_version = row_version + 1, updated_at = now()
        WHERE type = $1 AND state <> 'Resolved' AND last_seen_at < $2::timestamptz
        RETURNING ${COLUMNS}`,
      [type, runStartedAt, now, by, reason],
    );
    return rows.map(toIncident);
  }

  async operatorResolvedSubjects(type: IncidentType, subjects: string[]): Promise<Set<string>> {
    if (subjects.length === 0) return new Set();
    const { rows } = await this.pool.query<{ subject: string }>(
      `SELECT DISTINCT subject FROM operation.incident
        WHERE type = $1 AND state = 'Resolved' AND resolved_by <> 'system' AND subject = ANY($2::text[])`,
      [type, subjects],
    );
    return new Set(rows.map((r) => r.subject));
  }

  async get(id: string): Promise<StoredIncident | null> {
    if (!UUID.test(id)) return null;
    const { rows } = await this.pool.query<IncidentRow>(`SELECT ${COLUMNS} FROM operation.incident WHERE id = $1`, [id]);
    return rows[0] ? toIncident(rows[0]) : null;
  }

  async list(f: IncidentListFilter): Promise<StoredIncident[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (sql: string, value: unknown) => {
      params.push(value);
      where.push(sql.replace('?', `$${params.length}`));
    };
    if (f.state) add('state = ?', f.state);
    if (f.type) add('type = ?', f.type);
    if (f.severity) add('severity = ?', f.severity);
    if (f.stationId) add('station_id = ?', f.stationId);
    if (f.before) {
      params.push(f.before.detectedAt, f.before.id);
      where.push(`(detected_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
    }
    params.push(f.limit);
    const { rows } = await this.pool.query<IncidentRow>(
      `SELECT ${COLUMNS} FROM operation.incident ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY detected_at DESC, id DESC LIMIT $${params.length}`,
      params,
    );
    return rows.map(toIncident);
  }

  async update(id: string, expectedRowVersion: number, u: IncidentUpdate, now: string): Promise<StoredIncident | null> {
    const { rows } = await this.pool.query<IncidentRow>(
      `UPDATE operation.incident
          SET state = $3, acknowledged_at = $4::timestamptz, acknowledged_by = $5, resolved_at = $6::timestamptz, resolved_by = $7,
              resolution = $8, row_version = row_version + 1, updated_at = $9::timestamptz
        WHERE id = $1 AND row_version = $2
        RETURNING ${COLUMNS}`,
      [id, expectedRowVersion, u.state, u.acknowledgedAt, u.acknowledgedBy, u.resolvedAt, u.resolvedBy, u.resolution, now],
    );
    if (!rows[0]) optimisticConflicts.add(1, { type: 'incident' });
    return rows[0] ? toIncident(rows[0]) : null;
  }

  async countOpen(): Promise<OpenIncidentCount[]> {
    const { rows } = await this.pool.query<{ type: string; severity: string; count: number }>(
      `SELECT type, severity, count(*)::int AS count FROM operation.incident WHERE state <> 'Resolved' GROUP BY type, severity`,
    );
    return rows;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
