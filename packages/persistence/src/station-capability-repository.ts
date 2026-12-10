import type { OcppVersion, ProbeFailure, ReservationCapabilityReport, ReservationCapabilityResult, ReservationCapabilityView, ReservationSupport } from '@csms/contracts';
import type { CapacityFacts, StationCapabilityRepository } from '@csms/domain-stations';
import { withTransaction, type Pool, type Queryable } from './db.js';

interface CapabilityRow {
  support: ReservationSupport;
  enabled: boolean | null;
  ocpp_version: OcppVersion | null;
  evidence: Record<string, string>;
  observed_at: Date | null;
  last_probe_at: Date;
  last_probe_outcome: 'Observed' | 'Failed';
  last_probe_failure: ProbeFailure | null;
}

const NEVER_PROBED: ReservationCapabilityView = {
  support: 'Unknown',
  enabled: null,
  ocppVersion: null,
  observedAt: null,
  evidence: {},
  lastProbeAt: null,
  lastProbeOutcome: null,
  lastProbeFailure: null,
};

/** PostgreSQL implementation of the station capability port (ADR 0009 D3, D9). */
export class PgStationCapabilityRepository implements StationCapabilityRepository {
  constructor(private readonly pool: Pool) {}

  recordReservationCapability(stationId: string, report: ReservationCapabilityReport): Promise<ReservationCapabilityResult | null> {
    const observed = report.result.outcome === 'Observed' ? report.result.observation : null;
    const failure = report.result.outcome === 'Failed' ? report.result.failure : null;
    return withTransaction(this.pool, async (q) => {
      // 1. Append the evidence. The unique key makes a resent report a no-op. No row back and a known station: a resend.
      const inserted = await q.query<{ id: string }>(
        `INSERT INTO station.capability_probe_event
           (station_id, connection_id, ocpp_message_id, ocpp_version, probed_at, outcome, failure, support, enabled, evidence)
         SELECT s.station_id, $2::uuid, $3::text, $4::text, $5::timestamptz, $6::text, $7::text, $8::text, $9::boolean, $10::jsonb
           FROM station.station s WHERE s.station_id = $1
         ON CONFLICT ON CONSTRAINT capability_probe_event_key DO NOTHING
         RETURNING id`,
        [
          stationId, report.connectionId, report.ocppMessageId, report.ocppVersion, report.probedAt, report.result.outcome,
          failure, observed?.support ?? null, observed?.enabled ?? null, JSON.stringify(observed?.evidence ?? {}),
        ],
      );
      if (!inserted.rows[0]) {
        const existing = await q.query<{ applied: boolean }>(
          `SELECT applied FROM station.capability_probe_event WHERE station_id = $1 AND connection_id = $2 AND ocpp_message_id = $3`,
          [stationId, report.connectionId, report.ocppMessageId],
        );
        return existing.rows[0] ? { recorded: true as const, applied: existing.rows[0].applied } : null;
      }

      // 2. Make it the current capability, in one statement. Only the station's current connection may do that, and an
      //    older probe never overwrites a newer one. A failed probe touches the probe health only.
      const applied = await q.query(
        `INSERT INTO station.reservation_capability AS c
           (station_id, support, enabled, ocpp_version, evidence, observed_at, observed_connection_id,
            last_probe_at, last_probe_outcome, last_probe_failure)
         SELECT s.station_id, COALESCE($3::text, 'Unknown'), $4::boolean, $5::text, $6::jsonb, $7::timestamptz, $8::uuid,
                $2::timestamptz, $9::text, $10::text
           FROM station.station s WHERE s.station_id = $1 AND s.connected_connection_id = $11::uuid
         ON CONFLICT (station_id) DO UPDATE SET
           support = CASE WHEN EXCLUDED.last_probe_outcome = 'Observed' THEN EXCLUDED.support ELSE c.support END,
           enabled = CASE WHEN EXCLUDED.last_probe_outcome = 'Observed' THEN EXCLUDED.enabled ELSE c.enabled END,
           ocpp_version = CASE WHEN EXCLUDED.last_probe_outcome = 'Observed' THEN EXCLUDED.ocpp_version ELSE c.ocpp_version END,
           evidence = CASE WHEN EXCLUDED.last_probe_outcome = 'Observed' THEN EXCLUDED.evidence ELSE c.evidence END,
           observed_at = CASE WHEN EXCLUDED.last_probe_outcome = 'Observed' THEN EXCLUDED.observed_at ELSE c.observed_at END,
           observed_connection_id = CASE WHEN EXCLUDED.last_probe_outcome = 'Observed' THEN EXCLUDED.observed_connection_id ELSE c.observed_connection_id END,
           last_probe_at = EXCLUDED.last_probe_at,
           last_probe_outcome = EXCLUDED.last_probe_outcome,
           last_probe_failure = EXCLUDED.last_probe_failure,
           updated_at = now()
         WHERE c.last_probe_at < EXCLUDED.last_probe_at`,
        [
          stationId, report.probedAt, observed?.support ?? null, observed?.enabled ?? null, observed ? report.ocppVersion : null,
          JSON.stringify(observed?.evidence ?? {}), observed ? report.probedAt : null, observed ? report.connectionId : null,
          report.result.outcome, failure, report.connectionId,
        ],
      );
      const wasApplied = (applied.rowCount ?? 0) > 0;
      if (wasApplied) await q.query('UPDATE station.capability_probe_event SET applied = true WHERE id = $1', [inserted.rows[0].id]);
      return { recorded: true as const, applied: wasApplied };
    });
  }

  getReservationCapability(stationId: string): Promise<ReservationCapabilityView> {
    return readReservationCapability(this.pool, stationId);
  }

  getCapacityFacts(stationId: string): Promise<CapacityFacts | null> {
    return readCapacityFacts(this.pool, stationId);
  }
}

/**
 * The station's current reservation capability: the last successful observation, however old. Takes a pool or a
 * transaction, so the admission transaction reads it under the station lock.
 */
export async function readReservationCapability(q: Queryable, stationId: string): Promise<ReservationCapabilityView> {
  const { rows } = await q.query<CapabilityRow>(
    `SELECT support, enabled, ocpp_version, evidence, observed_at, last_probe_at, last_probe_outcome, last_probe_failure
       FROM station.reservation_capability WHERE station_id = $1`,
    [stationId],
  );
  const r = rows[0];
  if (!r) return NEVER_PROBED;
  return {
    support: r.support,
    enabled: r.enabled,
    ocppVersion: r.ocpp_version,
    observedAt: r.observed_at?.toISOString() ?? null,
    evidence: r.evidence,
    lastProbeAt: r.last_probe_at.toISOString(),
    lastProbeOutcome: r.last_probe_outcome,
    lastProbeFailure: r.last_probe_failure,
  };
}

/** Connector or EVSE inventory, statuses and occupied slots of a station. Null for an unknown station. */
export async function readCapacityFacts(q: Queryable, stationId: string): Promise<CapacityFacts | null> {
  const station = await q.query<{ protocol_version: OcppVersion | null }>(
    'SELECT protocol_version FROM station.station WHERE station_id = $1',
    [stationId],
  );
  if (!station.rows[0]) return null;
  const protocolVersion = station.rows[0].protocol_version;
  const empty: CapacityFacts = { protocolVersion, connectors: [], evseConnectors: [], occupiedSlotIds: [], observedAt: null };
  if (protocolVersion === null) return empty;

  // One protocol per station: the version of its last accepted boot decides which inventory counts.
  // Sequential, not Promise.all: a transaction connection runs one statement at a time.
  if (protocolVersion === '1.6') {
    const c = await q.query<{ connector_id: number; status: string | null; status_at: Date | null }>(
      'SELECT connector_id, status, status_at FROM station.connector WHERE station_id = $1 ORDER BY connector_id',
      [stationId],
    );
    const s = await q.query<{ slot: number }>(
      `SELECT DISTINCT connector_id AS slot FROM session.charging_session
        WHERE station_id = $1 AND state = 'Active' AND ocpp_version = '1.6' AND connector_id IS NOT NULL`,
      [stationId],
    );
    return {
      ...empty,
      connectors: c.rows.map((r) => ({ connectorId: r.connector_id, status: r.status })),
      occupiedSlotIds: s.rows.map((r) => r.slot),
      observedAt: latest(c.rows.map((r) => r.status_at)),
    };
  }
  const c = await q.query<{ evse_id: number; connector_id: number; status: string | null; status_at: Date | null }>(
    'SELECT evse_id, connector_id, status, status_at FROM station.evse_connector WHERE station_id = $1 ORDER BY evse_id, connector_id',
    [stationId],
  );
  const s = await q.query<{ slot: number }>(
    `SELECT DISTINCT evse_id AS slot FROM session.charging_session
      WHERE station_id = $1 AND state = 'Active' AND ocpp_version = '2.0.1' AND evse_id IS NOT NULL`,
    [stationId],
  );
  return {
    ...empty,
    evseConnectors: c.rows.map((r) => ({ evseId: r.evse_id, connectorId: r.connector_id, status: r.status })),
    occupiedSlotIds: s.rows.map((r) => r.slot),
    observedAt: latest(c.rows.map((r) => r.status_at)),
  };
}

function latest(times: Array<Date | null>): string | null {
  const ms = times.filter((t): t is Date => t !== null).map((t) => t.getTime());
  return ms.length === 0 ? null : new Date(Math.max(...ms)).toISOString();
}
