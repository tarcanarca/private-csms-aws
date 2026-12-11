import { randomUUID } from 'node:crypto';
import type { ReservationView } from '@csms/contracts';
import { insertStation } from '@csms/persistence';
import { expect } from 'vitest';
import type { TestDatabase } from './db.js';
import { INTERNAL_TOKEN, OPERATOR_TOKEN } from './stack.js';

export const HOUR = 3_600_000;
export const inFuture = (ms = HOUR) => new Date(Date.now() + ms).toISOString();

/**
 * Shared setup for the Phase 5 integration tests that talk to Control over HTTP and look into PostgreSQL: stations as a
 * gateway would leave them, drivers with tags, reservations, and the OCPP-shaped internal calls (Authorize, start).
 * No gateway and no charger: the same internal endpoints a gateway uses.
 */
export function reservationWorld(db: TestDatabase, controlUrl: string) {
  let n = 0;
  const call = (method: string, p: string, body: unknown | undefined, token: string, headers: Record<string, string> = {}) =>
    fetch(controlUrl + p, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  const internal = (method: string, p: string, body?: unknown) => call(method, p, body, INTERNAL_TOKEN);
  const operator = (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => call(method, p, body, OPERATOR_TOKEN, headers);

  interface Station { stationId: string; connectionId: string; epoch: number; protocol: '1.6' | '2.0.1' }

  /** A booted, probed (Supported) station with `slots` free connectors (1.6) or EVSEs (2.0.1), connected on a fresh connection. */
  async function station(o: { protocol?: '1.6' | '2.0.1'; slots?: number; probe?: boolean } = {}): Promise<Station> {
    const protocol = o.protocol ?? '1.6';
    const stationId = `RW-${++n}-${randomUUID().slice(0, 4)}`;
    await insertStation(db.pool, stationId, 'Accepted', 'hash');
    const connectionId = randomUUID();
    const res = await internal('POST', `/internal/stations/${stationId}/connectivity`, { event: 'connected', connectionId, at: new Date().toISOString() });
    const epoch = ((await res.json()) as { connectionEpoch: number }).connectionEpoch;
    await db.pool.query('UPDATE station.station SET protocol_version = $2 WHERE station_id = $1', [stationId, protocol]);
    for (let i = 1; i <= (o.slots ?? 2); i++) {
      if (protocol === '2.0.1') {
        await db.pool.query('INSERT INTO station.evse_connector (station_id, evse_id, connector_id, status, status_at) VALUES ($1, $2, 1, $3, now())', [stationId, i, 'Available']);
      } else {
        await db.pool.query('INSERT INTO station.connector (station_id, connector_id, status, status_at) VALUES ($1, $2, $3, now())', [stationId, i, 'Available']);
      }
    }
    const s = { stationId, connectionId, epoch, protocol };
    if (o.probe !== false) await reportProbe(s);
    return s;
  }
  async function reportProbe(s: Station, result: { support: string; enabled: boolean | null } = { support: 'Supported', enabled: s.protocol === '2.0.1' ? true : null }) {
    const res = await internal('POST', `/internal/stations/${s.stationId}/reservation-capability`, {
      connectionId: s.connectionId, ocppVersion: s.protocol, ocppMessageId: randomUUID(), probedAt: new Date().toISOString(),
      result: { outcome: 'Observed', observation: { ...result, evidence: {} } },
    });
    expect(res.status).toBe(200);
  }

  interface Driver { id: string; token: string; idTags: string[] }
  async function driver(o: { tags?: number } = {}): Promise<Driver> {
    const { rows } = await db.pool.query<{ id: string; group_token: string }>(`INSERT INTO access.driver (display_name) VALUES ('RW') RETURNING id, group_token`);
    const d = { id: rows[0]!.id, token: rows[0]!.group_token, idTags: [] as string[] };
    for (let i = 0; i < (o.tags ?? 1); i++) {
      const idTag = `T${randomUUID().replace(/-/g, '').slice(0, 15).toUpperCase()}`;
      expect((await operator('POST', `/api/v1/drivers/${d.id}/tags`, { idTag })).status).toBe(201);
      d.idTags.push(idTag);
    }
    return d;
  }

  const reserveRaw = (stationId: string, driverId: string, expiresAt = inFuture(), key = randomUUID()) =>
    operator('POST', `/api/v1/stations/${stationId}/reservations`, { driverId, expiresAt }, { 'idempotency-key': key });
  /** Creates a reservation through the operator API. */
  async function reserve(stationId: string, driverId: string, expiresAt = inFuture()): Promise<ReservationView> {
    const res = await reserveRaw(stationId, driverId, expiresAt);
    expect(res.status).toBe(201);
    return (await res.json()) as ReservationView;
  }
  const reservation = async (id: string) => (await (await operator('GET', `/api/v1/reservations/${id}`)).json()) as ReservationView;
  const setEnforcement = (id: string, enforcement: string) => db.pool.query('UPDATE operation.reservation SET enforcement = $2 WHERE id = $1', [id, enforcement]);
  /** What the charger's acceptance does, without a gateway: the reservation is Confirmed. */
  const confirm = (id: string) => setEnforcement(id, 'Confirmed');

  const authorize = async (s: Station, idTag: string, over: { connectionId?: string } = {}) => {
    const res = await internal('POST', '/internal/ocpp/authorize', {
      stationId: s.stationId, ocppVersion: s.protocol, connectionId: over.connectionId ?? s.connectionId, ocppMessageId: randomUUID(), idTag,
      ...(s.protocol === '2.0.1' && { idTokenType: 'ISO14443' }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { status: string; driverGroupToken?: string };
  };
  let meter = 0;
  /** OCPP 1.6 StartTransaction through the internal API. */
  async function startTransaction(s: Station, idTag: string, o: { reservationId?: number; connectorId?: number } = {}) {
    const res = await internal('POST', '/internal/ocpp/start-transaction', {
      stationId: s.stationId, ocppVersion: '1.6', connectionId: s.connectionId, ocppMessageId: randomUUID(), receivedAt: new Date().toISOString(),
      connectorId: o.connectorId ?? 1, idTag, meterStartWh: ++meter, timestamp: new Date().toISOString(), ...(o.reservationId !== undefined && { reservationId: o.reservationId }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { transactionId: number; authorizationStatus: string; driverGroupToken?: string };
  }
  /** OCPP 2.0.1 TransactionEvent Started through the internal API. `idToken: null` sends none. */
  async function started(s: Station, o: { idToken?: string | null; reservationId?: number; connectionId?: string; transactionId?: string; evseId?: number; timestamp?: string } = {}) {
    const transactionId = o.transactionId ?? `tx-${randomUUID().slice(0, 8)}`;
    const idToken = o.idToken === undefined ? undefined : o.idToken;
    const res = await internal('POST', '/internal/ocpp/transaction-event', {
      stationId: s.stationId, ocppVersion: '2.0.1', connectionId: o.connectionId ?? s.connectionId, ocppMessageId: randomUUID(), receivedAt: new Date().toISOString(),
      eventType: 'Started', transactionId, seqNo: 0, timestamp: o.timestamp ?? new Date().toISOString(), triggerReason: 'Authorized', evseId: o.evseId ?? 1, connectorId: 1,
      ...(idToken ? { idToken: { idToken, type: 'ISO14443' } } : {}), ...(o.reservationId !== undefined && { reservationId: o.reservationId }),
    });
    expect(res.status).toBe(200);
    return { transactionId, ...((await res.json()) as { authorizationStatus: string | null; driverGroupToken?: string }) };
  }

  const count = async (sql: string, args: unknown[] = []) => Number(((await db.pool.query<{ c: string }>(sql, args)).rows[0]!).c);
  const sessionRow = async (where: string, args: unknown[]) =>
    (await db.pool.query<{ id: string; driver_id: string | null; csms_reservation_id: string | null; authorization_status: string | null }>(
      `SELECT id, driver_id, csms_reservation_id, authorization_status FROM session.charging_session WHERE ${where}`, args,
    )).rows[0]!;
  const reserveNowCommand = async (reservationId: string) =>
    (await db.pool.query<{ id: string; state: string }>(`SELECT id, state FROM operation.remote_command WHERE reservation_id = $1 AND command_type = 'ReserveNow'`, [reservationId])).rows[0]!;
  const cancelCommand = async (reservationId: string) =>
    (await db.pool.query<{ id: string; state: string }>(`SELECT id, state FROM operation.remote_command WHERE reservation_id = $1 AND command_type = 'CancelReservation'`, [reservationId])).rows;
  const capacity = async (stationId: string) =>
    ((await (await operator('GET', `/api/v1/stations/${stationId}/reservation-capacity`)).json()) as { capacity: { usable: number; occupied: number; reserved: number; remaining: number } }).capacity;

  return {
    internal, operator, station, reportProbe, driver, reserve, reserveRaw, reservation, setEnforcement, confirm, authorize, startTransaction, started,
    count, sessionRow, reserveNowCommand, cancelCommand, capacity,
  };
}
export type ReservationWorld = ReturnType<typeof reservationWorld>;
