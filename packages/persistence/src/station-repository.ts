import type { BootDecision, BootRequest, ConnectivityEvent, ConnectivityResult, RegistrationStatus } from '@csms/contracts';
import {
  StationAlreadyExistsError,
  type KnownStation,
  type StationRecord,
  type StationRepository,
  type StationTx,
} from '@csms/domain-stations';
import { withTransaction, type Pool, type Queryable } from './db.js';
import { stationLockWait } from './telemetry.js';

interface StationRow {
  station_id: string;
  registration_status: RegistrationStatus;
  vendor: string | null;
  model: string | null;
  serial_number: string | null;
  firmware_version: string | null;
  protocol_version: '1.6' | '2.0.1' | null;
  last_boot_at: Date | null;
  boot_count: number;
  created_at: Date;
  last_seen_at: Date | null;
}

const VIEW_COLUMNS = `station_id, registration_status, vendor, model, serial_number,
  firmware_version, protocol_version, last_boot_at, boot_count, created_at, last_seen_at`;

function toView(r: StationRow): StationRecord {
  return {
    stationId: r.station_id,
    registrationStatus: r.registration_status,
    vendor: r.vendor,
    model: r.model,
    serialNumber: r.serial_number,
    firmwareVersion: r.firmware_version,
    protocolVersion: r.protocol_version,
    lastBootAt: r.last_boot_at?.toISOString() ?? null,
    bootCount: r.boot_count,
    createdAt: r.created_at.toISOString(),
    lastSeenAt: r.last_seen_at?.toISOString() ?? null,
  };
}

export async function insertStation(
  q: Queryable,
  stationId: string,
  status: RegistrationStatus,
  credentialHash: string,
): Promise<StationRecord> {
  try {
    const { rows } = await q.query<StationRow>(
      `INSERT INTO station.station (station_id, registration_status, credential_hash)
       VALUES ($1, $2, $3) RETURNING ${VIEW_COLUMNS}`,
      [stationId, status, credentialHash],
    );
    return toView(rows[0]!);
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw new StationAlreadyExistsError(stationId);
    throw err;
  }
}

export async function getStation(q: Queryable, stationId: string): Promise<StationRecord | null> {
  const { rows } = await q.query<StationRow>(
    `SELECT ${VIEW_COLUMNS} FROM station.station WHERE station_id = $1`,
    [stationId],
  );
  return rows[0] ? toView(rows[0]) : null;
}

export async function listStations(q: Queryable, limit: number, after?: string): Promise<StationRecord[]> {
  const { rows } = await q.query<StationRow>(
    `SELECT ${VIEW_COLUMNS} FROM station.station
     WHERE ($1::text IS NULL OR station_id > $1) ORDER BY station_id LIMIT $2`,
    [after ?? null, limit],
  );
  return rows.map(toView);
}

export async function getCredentialHash(q: Queryable, stationId: string): Promise<string | null> {
  const { rows } = await q.query<{ credential_hash: string | null }>(
    'SELECT credential_hash FROM station.station WHERE station_id = $1',
    [stationId],
  );
  return rows[0]?.credential_hash ?? null;
}

/** Row-lock the station so concurrent boots from different gateway replicas serialize. */
export async function lockStation(
  q: Queryable,
  stationId: string,
): Promise<KnownStation | null> {
  const started = performance.now();
  const { rows } = await q.query<{ station_id: string; registration_status: RegistrationStatus }>(
    'SELECT station_id, registration_status FROM station.station WHERE station_id = $1 FOR UPDATE',
    [stationId],
  );
  stationLockWait.record(performance.now() - started);
  return rows[0] ? { stationId: rows[0].station_id, registrationStatus: rows[0].registration_status } : null;
}

export async function findBootDecision(
  q: Queryable,
  stationId: string,
  connectionId: string,
  ocppMessageId: string,
): Promise<BootDecision | null> {
  const { rows } = await q.query<{
    decision_status: RegistrationStatus;
    decision_interval_seconds: number;
    decision_server_time: Date;
  }>(
    `SELECT decision_status, decision_interval_seconds, decision_server_time
       FROM station.boot_event
      WHERE station_id = $1 AND connection_id = $2 AND ocpp_message_id = $3`,
    [stationId, connectionId, ocppMessageId],
  );
  const r = rows[0];
  return r
    ? {
        status: r.decision_status,
        intervalSeconds: r.decision_interval_seconds,
        serverTime: r.decision_server_time.toISOString(),
      }
    : null;
}

/** Append the boot evidence and update the station's current state (caller holds the row lock). */
export async function recordBoot(q: Queryable, req: BootRequest, decision: BootDecision): Promise<void> {
  await q.query(
    `INSERT INTO station.boot_event
       (station_id, connection_id, ocpp_message_id, ocpp_version, received_at,
        decision_status, decision_interval_seconds, decision_server_time, protocol_payload)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      req.stationId,
      req.connectionId,
      req.ocppMessageId,
      req.ocppVersion,
      req.receivedAt,
      decision.status,
      decision.intervalSeconds,
      decision.serverTime,
      JSON.stringify(req.protocolPayload),
    ],
  );
  await q.query(
    `UPDATE station.station SET
       protocol_version = $2, vendor = $3, model = $4, serial_number = $5, firmware_version = $6,
       modem_iccid = $7, modem_imsi = $8,
       last_boot_at = GREATEST(COALESCE(last_boot_at, $9), $9),
       boot_count = boot_count + 1, updated_at = now()
     WHERE station_id = $1`,
    [
      req.stationId,
      req.ocppVersion,
      req.station.vendor,
      req.station.model,
      req.station.serialNumber ?? null,
      req.station.firmwareVersion ?? null,
      req.station.modemIccid ?? null,
      req.station.modemImsi ?? null,
      req.receivedAt,
    ],
  );
}
/**
 * Create the station, or reset its registration status and credential if it exists.
 * Boot-derived state (vendor, model, boot_count, ...) is never touched. For demo seeding only.
 */
export async function upsertStation(
  q: Queryable,
  stationId: string,
  status: RegistrationStatus,
  credentialHash: string | null,
): Promise<'created' | 'updated'> {
  const { rows } = await q.query<{ created: boolean }>(
    `INSERT INTO station.station (station_id, registration_status, credential_hash)
     VALUES ($1, $2, $3)
     ON CONFLICT (station_id) DO UPDATE
       SET registration_status = EXCLUDED.registration_status,
           credential_hash = EXCLUDED.credential_hash,
           updated_at = now()
     RETURNING (xmax = 0) AS created`,
    [stationId, status, credentialHash],
  );
  return rows[0]!.created ? 'created' : 'updated';
}

/**
 * Apply one connectivity report with a single atomic UPDATE (no separate lock statement).
 * - last_seen_at only moves forward (GREATEST), so late or reordered reports cannot rewind it.
 * - 'connected' replaces the connection unless a newer connect/disconnect was already applied. When it does,
 *   connection_epoch is incremented in the same UPDATE (ADR 0008 fencing); otherwise the report is `superseded`.
 * - 'disconnected' clears the connection only when it is the one that disconnected, so a stale
 *   disconnect arriving after a reconnect (possibly via another replica) changes nothing.
 * Returns null when the station does not exist.
 * The row lock taken by the UPDATE conflicts with the FOR SHARE lock of a command claim, so a bump and a claim
 * serialize.
 */
/**
 * Known limitation (ADR 0008, review finding 10): whether a `connected` report is stale is decided by comparing the
 * gateway-reported `at` with `connectivity_changed_at`, so it depends on gateway clocks. With gateway B's clock behind
 * gateway A's by more than the failover time, B's report is answered `superseded`. Behaviour is deliberately unchanged
 * here. The fencing guarantee does not rest on this comparison: the claim compares the connection id and epoch under a
 * row lock, so a stale owner is still fenced. Skew can only pick the wrong owner, not let two owners claim.
 */
export async function applyConnectivity(
  q: Queryable,
  stationId: string,
  event: ConnectivityEvent,
): Promise<ConnectivityResult | null> {
  const { rows } = await q.query<{ connection_epoch: string; old_epoch: string }>(
    `UPDATE station.station s SET
       last_seen_at = GREATEST(COALESCE(s.last_seen_at, $2::timestamptz), $2::timestamptz),
       connected_connection_id = CASE
         WHEN $3 = 'connected' AND (s.connectivity_changed_at IS NULL OR s.connectivity_changed_at <= $2::timestamptz)
           THEN $4::uuid
         WHEN $3 = 'disconnected' AND s.connected_connection_id = $4::uuid THEN NULL
         ELSE s.connected_connection_id END,
       connection_epoch = CASE
         WHEN $3 = 'connected' AND (s.connectivity_changed_at IS NULL OR s.connectivity_changed_at <= $2::timestamptz)
           THEN s.connection_epoch + 1
         ELSE s.connection_epoch END,
       connectivity_changed_at = CASE
         WHEN $3 = 'connected' AND (s.connectivity_changed_at IS NULL OR s.connectivity_changed_at <= $2::timestamptz)
           THEN $2::timestamptz
         WHEN $3 = 'disconnected' AND s.connected_connection_id = $4::uuid THEN $2::timestamptz
         ELSE s.connectivity_changed_at END,
       updated_at = now()
     FROM (SELECT station_id, connection_epoch AS old_epoch FROM station.station WHERE station_id = $1 FOR UPDATE) o
     WHERE s.station_id = o.station_id
     RETURNING s.connection_epoch, o.old_epoch`,
    [stationId, event.at, event.event, event.connectionId],
  );
  const r = rows[0];
  if (!r) return null;
  if (event.event !== 'connected') return { recorded: true };
  return Number(r.connection_epoch) > Number(r.old_epoch)
    ? { recorded: true, connectionEpoch: Number(r.connection_epoch) }
    : { recorded: true, superseded: true };
}
/** PostgreSQL implementation of the station port. */
export class PgStationRepository implements StationRepository {
  constructor(private readonly pool: Pool) {}

  withTransaction<T>(work: (tx: StationTx) => Promise<T>): Promise<T> {
    return withTransaction(this.pool, (q) =>
      work({
        lockStation: (id) => lockStation(q, id),
        findBootDecision: (id, conn, msg) => findBootDecision(q, id, conn, msg),
        recordBoot: (req, decision) => recordBoot(q, req, decision),
      }),
    );
  }
  getCredentialHash(stationId: string): Promise<string | null> {
    return getCredentialHash(this.pool, stationId);
  }
  insertStation(stationId: string, status: RegistrationStatus, credentialHash: string): Promise<StationRecord> {
    return insertStation(this.pool, stationId, status, credentialHash);
  }
  getStation(stationId: string): Promise<StationRecord | null> {
    return getStation(this.pool, stationId);
  }
  listStations(limit: number, after?: string): Promise<StationRecord[]> {
    return listStations(this.pool, limit, after);
  }
  recordConnectivity(stationId: string, event: ConnectivityEvent): Promise<ConnectivityResult | null> {
    return applyConnectivity(this.pool, stationId, event);
  }
}
