import type { OperationsSummary, OperationsSummaryRepository, SummaryQuery } from '@csms/domain-incidents';
import { PgIncidentRepository } from './incident-repository.js';
import type { Pool } from './db.js';

/**
 * Read-only counts for the operational gauges (ADR 0010 D5). Every figure is one aggregate query over an indexed or small
 * set, run on a fixed interval by one Coordinator, so the cost does not grow with the number of replicas. Each query runs
 * separately: a consistent snapshot across tables is not needed for a gauge.
 */
export class PgOperationsSummaryRepository implements OperationsSummaryRepository {
  constructor(private readonly pool: Pick<Pool, 'query'>) {}

  async read(query: SummaryQuery): Promise<Omit<OperationsSummary, 'generatedAt'>> {
    const [stations, sessions, incomplete, reservations, outbox, incidentsOpen] = await Promise.all([
      this.pool.query<{ total: number; online: number; offline: number; never: number }>(
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE last_seen_at >= $1::timestamptz)::int AS online,
                count(*) FILTER (WHERE last_seen_at < $1::timestamptz)::int AS offline,
                count(*) FILTER (WHERE last_seen_at IS NULL)::int AS never
           FROM station.station WHERE registration_status = 'Accepted'`,
        [query.onlineSince],
      ),
      this.pool.query<{ active: number }>(`SELECT count(*)::int AS active FROM session.charging_session WHERE state = 'Active'`),
      // Same rule as `completenessOf`/`isEndApplied` (packages/domain/sessions): Ended stored, not yet applied.
      this.pool.query<{ incomplete: number }>(
        `SELECT count(*)::int AS incomplete FROM session.transaction_stream
          WHERE ended_seq_no IS NOT NULL AND (next_seq_no IS NULL OR next_seq_no <= ended_seq_no)`,
      ),
      this.pool.query<{ pending: number }>(
        `SELECT count(*)::int AS pending FROM operation.reservation
          WHERE (lifecycle = 'Active' AND enforcement IN ('Pending', 'Unknown'))
             OR (lifecycle = 'Cancelled' AND enforcement = 'CancelPending')`,
      ),
      this.pool.query<{ unpublished: number; oldest: number | null }>(
        `SELECT count(*)::int AS unpublished,
                extract(epoch FROM ($1::timestamptz - min(created_at)))::float8 AS oldest
           FROM messaging.outbox_event WHERE event_type = 'CommandRequested' AND published_at IS NULL`,
        [query.now],
      ),
      new PgIncidentRepository(this.pool).countOpen(),
    ]);
    const s = stations.rows[0]!;
    const o = outbox.rows[0]!;
    return {
      stations: { total: s.total, online: s.online, offline: s.offline, neverConnected: s.never },
      sessions: { active: sessions.rows[0]!.active, incomplete: incomplete.rows[0]!.incomplete },
      reservations: { pendingUnsynced: reservations.rows[0]!.pending },
      outbox: { unpublished: o.unpublished, oldestAgeSeconds: o.oldest === null ? null : Math.max(0, o.oldest) },
      incidentsOpen,
    };
  }
}
