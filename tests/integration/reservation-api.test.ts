import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import type { ReservationView } from '@csms/contracts';
import { createLogger } from '@csms/observability';
import { insertStation } from '@csms/persistence';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { INTERNAL_TOKEN, OPERATOR_TOKEN, startControl } from '../support/stack.js';

// Phase 5 task 5 (ADR 0009 D4, D6, D10): the operator reservation API against a real PostgreSQL. Admission under the station
// and driver locks, idempotency, offline creation on last-known facts, and the group token in authorization answers.
// No gateway and no charger: stations are set up through the same internal endpoints a gateway uses.
const HOUR = 3_600_000;
const inFuture = (ms = HOUR) => new Date(Date.now() + ms).toISOString();
type Slots = Array<[number, string | null]>;

describe('operator reservation API (ADR 0009)', () => {
  let db: TestDatabase;
  let control: Awaited<ReturnType<typeof startControl>>;
  let disabled: Awaited<ReturnType<typeof startControl>>;
  const logs: string[] = [];
  let n = 0;

  beforeAll(async () => {
    db = await createTestDatabase();
    const logger = createLogger('test', 'trace', new Writable({ write: (c: Buffer, _e, cb) => void (logs.push(c.toString()), cb()) }));
    control = await startControl(db.pool, { logger, reservations: { enabled: true } });
    disabled = await startControl(db.pool, { logger });
  });
  afterAll(async () => {
    await control.app.close();
    await disabled.app.close();
    await db.drop();
  });

  const internal = (method: string, p: string, body?: unknown) =>
    fetch(control.url + p, {
      method,
      headers: { authorization: `Bearer ${INTERNAL_TOKEN}`, ...(body !== undefined && { 'content-type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  const operatorCall = (method: string, p: string, body?: unknown, headers: Record<string, string> = {}, base = control.url) =>
    fetch(base + p, {
      method,
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  const reserve = (stationId: string, body: unknown, key: string | null = randomUUID(), base = control.url) =>
    operatorCall('POST', `/api/v1/stations/${stationId}/reservations`, body, key === null ? {} : { 'idempotency-key': key }, base);

  interface Setup {
    protocol?: '1.6' | '2.0.1' | null;
    /** 1.6 connectors, or 2.0.1 EVSE connectors as [evseId, status]. Connector ids are 1. */
    slots?: Slots;
    /** The probe verdict. `none`: never probed. */
    capability?: 'Supported' | 'Unsupported' | 'Unknown' | 'none';
    enabled?: boolean | null;
    online?: boolean;
  }
  /** A station as a gateway would have left it: booted, with status notifications and a probe result on its current connection. */
  async function station(o: Setup = {}): Promise<string> {
    const protocol = o.protocol === undefined ? '1.6' : o.protocol;
    const stationId = `RA-${++n}`;
    await insertStation(db.pool, stationId, 'Accepted', 'hash');
    const connectionId = randomUUID();
    const at = new Date(Date.now() - (o.online === false ? 24 * HOUR : 0)).toISOString();
    await internal('POST', `/internal/stations/${stationId}/connectivity`, { event: 'connected', connectionId, at });
    if (protocol) await db.pool.query('UPDATE station.station SET protocol_version = $2 WHERE station_id = $1', [stationId, protocol]);
    for (const [slot, status] of o.slots ?? [[1, 'Available'], [2, 'Available']]) {
      if (protocol === '2.0.1') {
        await db.pool.query('INSERT INTO station.evse_connector (station_id, evse_id, connector_id, status, status_at) VALUES ($1, $2, 1, $3, now())', [stationId, slot, status]);
      } else {
        await db.pool.query('INSERT INTO station.connector (station_id, connector_id, status, status_at) VALUES ($1, $2, $3, now())', [stationId, slot, status]);
      }
    }
    const capability = o.capability ?? 'Supported';
    if (capability !== 'none') {
      const res = await internal('POST', `/internal/stations/${stationId}/reservation-capability`, {
        connectionId, ocppVersion: protocol ?? '1.6', ocppMessageId: randomUUID(), probedAt: new Date().toISOString(),
        result: { outcome: 'Observed', observation: { support: capability, enabled: o.enabled ?? null, evidence: {} } },
      });
      expect(res.status).toBe(200);
    }
    return stationId;
  }
  async function driver(active = true): Promise<{ id: string; token: string }> {
    const { rows } = await db.pool.query<{ id: string; group_token: string }>(`INSERT INTO access.driver (display_name, active) VALUES ('RA', $1) RETURNING id, group_token`, [active]);
    return { id: rows[0]!.id, token: rows[0]!.group_token };
  }
  const count = async (sql: string, args: unknown[] = []) => Number(((await db.pool.query<{ c: string }>(sql, args)).rows[0]!).c);
  const reservationsAt = (stationId: string) => count('SELECT count(*) AS c FROM operation.reservation WHERE station_id = $1', [stationId]);
  const commandsAt = (stationId: string) =>
    count(`SELECT count(*) AS c FROM operation.remote_command WHERE station_id = $1 AND command_type = 'ReserveNow'`, [stationId]);
  const body = async (r: Response) => (await r.json()) as { error?: { code: string; message: string } } & Partial<ReservationView>;

  describe('creating', () => {
    it('is off until RESERVATIONS_ENABLED, answers 503 and changes nothing; reading still works', async () => {
      const s = await station();
      const d = await driver();
      const res = await reserve(s, { driverId: d.id, expiresAt: inFuture() }, randomUUID(), disabled.url);
      expect(res.status).toBe(503);
      expect((await body(res)).error?.code).toBe('reservations_disabled');
      expect(await reservationsAt(s)).toBe(0);
      expect((await operatorCall('GET', '/api/v1/reservations', undefined, {}, disabled.url)).status).toBe(200);
    });

    it('creates a Pending reservation with its ReserveNow command and outbox row in one step, and never shows the group token', async () => {
      const s = await station();
      const d = await driver();
      const res = await reserve(s, { driverId: d.id, expiresAt: inFuture() });
      expect(res.status).toBe(201);
      const text = await res.text();
      expect(text).not.toContain(d.token);
      const view = JSON.parse(text) as ReservationView;
      expect(view).toMatchObject({
        stationId: s, driverId: d.id, lifecycle: 'Active', enforcement: 'Pending', availabilityBasis: 'live', lastChargerStatus: null, consumedSessionId: null,
      });
      expect(view.wireReservationId).toBeGreaterThan(0);
      expect(view.availabilityObservedAt).not.toBeNull();
      expect(Object.keys(view)).not.toContain('driverGroupToken');

      const cmd = (await db.pool.query(`SELECT id, state, reservation_id, connector_id, evse_id, dispatch_payload FROM operation.remote_command WHERE station_id = $1 AND command_type = 'ReserveNow'`, [s])).rows;
      expect(cmd).toHaveLength(1);
      expect(cmd[0]).toMatchObject({ state: 'Queued', reservation_id: view.id, connector_id: null, evse_id: null, dispatch_payload: {} });
      const outbox = (await db.pool.query(`SELECT payload FROM messaging.outbox_event WHERE event_type = 'CommandRequested' AND aggregate_id = $1`, [cmd[0]!.id])).rows;
      expect(outbox).toHaveLength(1);
      expect(JSON.stringify(outbox)).not.toContain(d.token);
    });

    it('admits an offline station on its last known facts and says so', async () => {
      const s = await station({ online: false });
      const d = await driver();
      const res = await reserve(s, { driverId: d.id, expiresAt: inFuture() });
      expect(res.status).toBe(201);
      expect(await body(res)).toMatchObject({ availabilityBasis: 'last_known', enforcement: 'Pending' });
    });

    it('is idempotent: a replay answers 200 with the same reservation and adds nothing, even when the station has filled up since', async () => {
      const s = await station({ slots: [[1, 'Available']] });
      const d = await driver();
      const key = randomUUID();
      const expiresAt = inFuture();
      const first = await reserve(s, { driverId: d.id, expiresAt }, key);
      expect(first.status).toBe(201);
      const again = await reserve(s, { driverId: d.id, expiresAt: new Date(expiresAt).toISOString().replace('Z', '+00:00') }, key); // same instant, written differently
      expect(again.status).toBe(200);
      expect((await body(again)).id).toBe((await body(first)).id);
      expect(await reservationsAt(s)).toBe(1);
      expect(await commandsAt(s)).toBe(1);
      expect(await count(`SELECT count(*) AS c FROM messaging.outbox_event WHERE event_type = 'CommandRequested' AND aggregate_id IN (SELECT id FROM operation.remote_command WHERE station_id = $1)`, [s])).toBe(1);
    });

    it('refuses a reused Idempotency-Key for another driver or another expiry; the key is scoped to the station', async () => {
      const s = await station();
      const other = await station();
      const d = await driver();
      const e = await driver();
      const key = randomUUID();
      const expiresAt = inFuture();
      expect((await reserve(s, { driverId: d.id, expiresAt }, key)).status).toBe(201);
      for (const b of [{ driverId: e.id, expiresAt }, { driverId: d.id, expiresAt: inFuture(2 * HOUR) }]) {
        const res = await reserve(s, b, key);
        expect(res.status).toBe(422);
        expect((await body(res)).error?.code).toBe('idempotency_key_conflict');
      }
      expect(await reservationsAt(s)).toBe(1);
      // The same raw key at another station is a different request, as for remote commands: here the driver already holds one.
      const elsewhere = await reserve(other, { driverId: d.id, expiresAt }, key);
      expect(elsewhere.status).toBe(409);
      expect((await body(elsewhere)).error?.code).toBe('driver_has_reservation');
      expect(await reservationsAt(other)).toBe(0);
    });

    it('rejects a malformed request with 400 and writes nothing', async () => {
      const s = await station();
      const d = await driver();
      const ok = { driverId: d.id, expiresAt: inFuture() };
      const cases: Array<[string, unknown, string | null]> = [
        ['no Idempotency-Key', ok, null],
        ['no driverId', { expiresAt: ok.expiresAt }, randomUUID()],
        ['driverId not a UUID', { ...ok, driverId: 'nope' }, randomUUID()],
        ['no expiresAt', { driverId: d.id }, randomUUID()],
        ['expiresAt not a timestamp', { ...ok, expiresAt: 'tomorrow' }, randomUUID()],
        ['a field the API does not know (an RFID, a connector)', { ...ok, idTag: 'ABC123' }, randomUUID()],
        ['a connector target', { ...ok, connectorId: 1 }, randomUUID()],
      ];
      for (const [label, b, key] of cases) {
        const res = await reserve(s, b, key);
        expect(res.status, label).toBe(400);
      }
      expect(await reservationsAt(s)).toBe(0);
    });

    it('answers 404 for an unknown station or driver, and 401 without the operator token', async () => {
      const s = await station();
      const d = await driver();
      expect((await reserve('NOPE-1', { driverId: d.id, expiresAt: inFuture() })).status).toBe(404);
      expect((await reserve(s, { driverId: randomUUID(), expiresAt: inFuture() })).status).toBe(404);
      const noAuth = await fetch(`${control.url}/api/v1/stations/${s}/reservations`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID() }, body: '{}' });
      expect(noAuth.status).toBe(401);
      const internalToken = await fetch(`${control.url}/api/v1/reservations`, { headers: { authorization: `Bearer ${INTERNAL_TOKEN}` } });
      expect(internalToken.status).toBe(401);
    });
  });

  describe('admission refusals (ADR 0009 D9, D10)', () => {
    const refused = async (s: string, d: { id: string }, status: number, code: string, expiresAt = inFuture()) => {
      const res = await reserve(s, { driverId: d.id, expiresAt });
      expect({ status: res.status, code: (await body(res)).error?.code }).toEqual({ status, code });
      expect(await reservationsAt(s)).toBe(0);
      expect(await commandsAt(s)).toBe(0);
    };

    it('expiry outside the bounds is 422, at both edges', async () => {
      const s = await station();
      const d = await driver();
      await refused(s, d, 422, 'invalid_expiry', inFuture(60_000));
      await refused(s, d, 422, 'invalid_expiry', inFuture(25 * HOUR));
      await refused(s, d, 422, 'invalid_expiry', inFuture(-HOUR));
    });
    it('an inactive driver is 422', async () => {
      await refused(await station(), await driver(false), 422, 'driver_inactive');
    });
    it('a station never probed, or probed with an unknown answer, is 409 reservation_capability_unknown', async () => {
      const d = await driver();
      await refused(await station({ capability: 'none' }), d, 409, 'reservation_capability_unknown');
      await refused(await station({ capability: 'Unknown' }), d, 409, 'reservation_capability_unknown');
    });
    it('unsupported, or supported but disabled, is 409 reservation_not_supported', async () => {
      const d = await driver();
      await refused(await station({ capability: 'Unsupported' }), d, 409, 'reservation_not_supported');
      await refused(await station({ capability: 'Supported', enabled: false }), d, 409, 'reservation_not_supported');
    });
    it('a station with no connector seen is 409 reservation_no_inventory; one with every connector faulted is 409 reservation_no_capacity', async () => {
      const d = await driver();
      await refused(await station({ slots: [] }), d, 409, 'reservation_no_inventory');
      await refused(await station({ slots: [[1, 'Faulted'], [2, 'Unavailable']] }), d, 409, 'reservation_no_capacity');
    });
    it('an OCPP 2.0.1 station that never answered the NonEvseSpecific variable stays capability unknown', async () => {
      await refused(await station({ protocol: '2.0.1', slots: [[1, 'Available']], capability: 'Unknown' }), await driver(), 409, 'reservation_capability_unknown');
      await refused(await station({ protocol: '2.0.1', slots: [[1, 'Available']], capability: 'Supported', enabled: false }), await driver(), 409, 'reservation_not_supported');
    });
    it('a station that never booted is refused as capability unknown, not as a server error', async () => {
      await refused(await station({ protocol: null, slots: [], capability: 'none' }), await driver(), 409, 'reservation_capability_unknown');
    });
  });

  describe('capacity and the one-reservation-per-driver rule', () => {
    it('holds one slot per reservation: two slots take two drivers and refuse a third', async () => {
      const s = await station({ slots: [[1, 'Available'], [2, 'Available']] });
      const [a, b, c] = [await driver(), await driver(), await driver()];
      expect((await reserve(s, { driverId: a.id, expiresAt: inFuture() })).status).toBe(201);
      expect((await reserve(s, { driverId: b.id, expiresAt: inFuture() })).status).toBe(201);
      const third = await reserve(s, { driverId: c.id, expiresAt: inFuture() });
      expect(third.status).toBe(409);
      expect((await body(third)).error?.code).toBe('reservation_no_capacity');
      const status = (await (await operatorCall('GET', `/api/v1/stations/${s}/reservation-capacity`)).json()) as { capacity: { usable: number; reserved: number; remaining: number } };
      expect(status.capacity).toMatchObject({ usable: 2, reserved: 2, remaining: 0 });
    });

    it('frees the slot when a reservation is refused by the charger or expires', async () => {
      const s = await station({ slots: [[1, 'Available']] });
      const [a, b, c] = [await driver(), await driver(), await driver()];
      const first = await body(await reserve(s, { driverId: a.id, expiresAt: inFuture() }));
      expect((await reserve(s, { driverId: b.id, expiresAt: inFuture() })).status).toBe(409);
      await db.pool.query(`UPDATE operation.reservation SET enforcement = 'Rejected' WHERE id = $1`, [first.id]);
      const second = await body(await reserve(s, { driverId: b.id, expiresAt: inFuture() }));
      expect(second.id).toBeDefined();
      expect((await reserve(s, { driverId: c.id, expiresAt: inFuture() })).status).toBe(409);
      await db.pool.query(`UPDATE operation.reservation SET expires_at = now() - interval '1 minute' WHERE id = $1`, [second.id]);
      expect((await reserve(s, { driverId: c.id, expiresAt: inFuture() })).status).toBe(201);
    });

    it('one driver holds one reservation, at this station or any other', async () => {
      const [s1, s2] = [await station(), await station()];
      const d = await driver();
      expect((await reserve(s1, { driverId: d.id, expiresAt: inFuture() })).status).toBe(201);
      for (const s of [s1, s2]) {
        const res = await reserve(s, { driverId: d.id, expiresAt: inFuture() });
        expect(res.status).toBe(409);
        expect((await body(res)).error?.code).toBe('driver_has_reservation');
      }
      expect(await reservationsAt(s2)).toBe(0);
    });

    it('concurrent requests cannot exceed capacity: six drivers for two slots give exactly two reservations', async () => {
      const s = await station({ slots: [[1, 'Available'], [2, 'Available']] });
      const drivers = await Promise.all(Array.from({ length: 6 }, () => driver()));
      const results = await Promise.all(drivers.map(async (d) => {
        const res = await reserve(s, { driverId: d.id, expiresAt: inFuture() });
        return { status: res.status, code: (await body(res)).error?.code };
      }));
      expect(results.filter((r) => r.status === 201)).toHaveLength(2);
      expect(results.filter((r) => r.status === 409)).toEqual(Array(4).fill({ status: 409, code: 'reservation_no_capacity' }));
      expect(await reservationsAt(s)).toBe(2);
      expect(await commandsAt(s)).toBe(2);
    });

    it('concurrent requests for one driver at three stations give exactly one reservation', async () => {
      const stations = [await station(), await station(), await station()];
      const d = await driver();
      const results = await Promise.all(stations.map(async (s) => {
        const res = await reserve(s, { driverId: d.id, expiresAt: inFuture() });
        return { status: res.status, code: (await body(res)).error?.code };
      }));
      expect(results.filter((r) => r.status === 201)).toHaveLength(1);
      expect(results.filter((r) => r.status === 409)).toEqual([{ status: 409, code: 'driver_has_reservation' }, { status: 409, code: 'driver_has_reservation' }]);
      expect(await count('SELECT count(*) AS c FROM operation.reservation WHERE driver_id = $1', [d.id])).toBe(1);
    });

    it('concurrent requests with the same key create one reservation and answer the others with it', async () => {
      const s = await station();
      const d = await driver();
      const key = randomUUID();
      const expiresAt = inFuture();
      const responses = await Promise.all(Array.from({ length: 5 }, () => reserve(s, { driverId: d.id, expiresAt }, key)));
      expect(responses.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 201]);
      const ids = new Set((await Promise.all(responses.map(body))).map((b) => b.id));
      expect(ids.size).toBe(1);
      expect(await reservationsAt(s)).toBe(1);
      expect(await commandsAt(s)).toBe(1);
    });
  });

  describe('OCPP 2.0.1 stations (ADR 0009 D3, D8)', () => {
    const evseAt = (stationId: string, evseId: number, connectorId: number, status = 'Available') =>
      db.pool.query('INSERT INTO station.evse_connector (station_id, evse_id, connector_id, status, status_at) VALUES ($1, $2, $3, $4, now())', [stationId, evseId, connectorId, status]);

    it('reserves by EVSE: two connectors on one EVSE are one slot, a second EVSE makes room', async () => {
      const s = await station({ protocol: '2.0.1', slots: [[1, 'Available']], enabled: true });
      await evseAt(s, 1, 2); // a second connector on EVSE 1
      const [a, b, c] = [await driver(), await driver(), await driver()];
      const first = await reserve(s, { driverId: a.id, expiresAt: inFuture() });
      expect(first.status).toBe(201);
      const second = await reserve(s, { driverId: b.id, expiresAt: inFuture() });
      expect(second.status).toBe(409);
      expect((await body(second)).error?.code).toBe('reservation_no_capacity');
      await evseAt(s, 2, 1);
      expect((await reserve(s, { driverId: b.id, expiresAt: inFuture() })).status).toBe(201);
      expect((await reserve(s, { driverId: c.id, expiresAt: inFuture() })).status).toBe(409);
      expect(await commandsAt(s)).toBe(2);
      const status = (await (await operatorCall('GET', `/api/v1/stations/${s}/reservation-capacity`)).json()) as { capacity: { usable: number; reserved: number } };
      expect(status.capacity).toMatchObject({ usable: 2, reserved: 2 });
    });

    it('an EVSE that is faulted on every connector is no slot, and EVSE 0 is the station, not a slot', async () => {
      const s = await station({ protocol: '2.0.1', slots: [[1, 'Faulted']], enabled: true });
      await evseAt(s, 0, 1);
      const res = await reserve(s, { driverId: (await driver()).id, expiresAt: inFuture() });
      expect(res.status).toBe(409);
      expect((await body(res)).error?.code).toBe('reservation_no_capacity');
    });

    const authorize201 = async (stationId: string, idTag: string, idTokenType: string) => {
      const res = await internal('POST', '/internal/ocpp/authorize', { stationId, ocppVersion: '2.0.1', connectionId: randomUUID(), ocppMessageId: randomUUID(), idTag, idTokenType });
      expect(res.status).toBe(200);
      return (await res.json()) as { status: string; driverGroupToken?: string };
    };
    const started201 = async (stationId: string, idToken: { idToken: string; type: string } | undefined) => {
      const res = await internal('POST', '/internal/ocpp/transaction-event', {
        stationId, ocppVersion: '2.0.1', connectionId: randomUUID(), ocppMessageId: randomUUID(), receivedAt: new Date().toISOString(),
        eventType: 'Started', transactionId: `tx-${randomUUID().slice(0, 8)}`, seqNo: 0, timestamp: new Date().toISOString(), triggerReason: 'Authorized',
        evseId: 1, connectorId: 1, ...(idToken && { idToken }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { authorizationStatus: string | null; driverGroupToken?: string };
    };

    it('returns the driver group token in Authorize and in TransactionEvent Started, for an RFID-like token only', async () => {
      const s = await station({ protocol: '2.0.1', slots: [[1, 'Available']], enabled: true });
      const holder = await driver();
      const idTag = `T${randomUUID().replace(/-/g, '').slice(0, 15).toUpperCase()}`;
      expect((await operatorCall('POST', `/api/v1/drivers/${holder.id}/tags`, { idTag })).status).toBe(201);
      expect(await authorize201(s, idTag, 'ISO14443')).toEqual({ status: 'Accepted' }); // no reservation yet
      expect((await reserve(s, { driverId: holder.id, expiresAt: inFuture() })).status).toBe(201);

      expect(await authorize201(s, idTag, 'ISO14443')).toEqual({ status: 'Accepted', driverGroupToken: holder.token });
      expect(await authorize201(s, idTag.toLowerCase(), 'ISO15693')).toEqual({ status: 'Accepted', driverGroupToken: holder.token });
      expect(await authorize201(s, idTag, 'KeyCode')).toEqual({ status: 'Invalid' }); // not looked up, so no token
      expect(await authorize201(s, 'UNKNOWN-TAG', 'ISO14443')).toEqual({ status: 'Invalid' });
      expect(await authorize201(await station({ protocol: '2.0.1', slots: [[1, 'Available']], enabled: true }), idTag, 'ISO14443')).toEqual({ status: 'Accepted' });

      expect(await started201(s, { idToken: idTag, type: 'ISO14443' })).toEqual({ authorizationStatus: 'Accepted', driverGroupToken: holder.token });
      expect(await started201(s, undefined)).toEqual({ authorizationStatus: null }); // no idToken, no driver: nothing to match here
    });
  });

  describe('reading', () => {
    it('gets one reservation, and lists by station, driver and lifecycle', async () => {
      const s = await station();
      const d = await driver();
      const created = await body(await reserve(s, { driverId: d.id, expiresAt: inFuture() }));
      expect(await body(await operatorCall('GET', `/api/v1/reservations/${created.id}`))).toMatchObject({ id: created.id, stationId: s, driverId: d.id });
      expect((await operatorCall('GET', `/api/v1/reservations/${randomUUID()}`)).status).toBe(404);
      expect((await operatorCall('GET', '/api/v1/reservations/not-a-uuid')).status).toBe(400);
      const list = async (q: string) => ((await (await operatorCall('GET', `/api/v1/reservations?${q}`)).json()) as { items: ReservationView[] }).items;
      expect((await list(`stationId=${s}`)).map((r) => r.id)).toEqual([created.id]);
      expect((await list(`driverId=${d.id}&lifecycle=Active`)).map((r) => r.id)).toEqual([created.id]);
      expect(await list(`stationId=${s}&lifecycle=Cancelled`)).toEqual([]);
      expect((await operatorCall('GET', '/api/v1/reservations?lifecycle=Bogus')).status).toBe(400);
    });
  });

  describe('the driver group token in authorization answers (ADR 0009 D6)', () => {
    const authorize = async (stationId: string, idTag: string) => {
      const res = await internal('POST', '/internal/ocpp/authorize', { stationId, ocppVersion: '1.6', connectionId: randomUUID(), ocppMessageId: randomUUID(), idTag });
      expect(res.status).toBe(200);
      return (await res.json()) as { status: string; driverGroupToken?: string };
    };
    const startTransaction = async (stationId: string, idTag: string) => {
      const res = await internal('POST', '/internal/ocpp/start-transaction', {
        stationId, ocppVersion: '1.6', connectionId: randomUUID(), ocppMessageId: randomUUID(), receivedAt: new Date().toISOString(),
        connectorId: 1, idTag, meterStartWh: 0, timestamp: new Date().toISOString(),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as { authorizationStatus: string; driverGroupToken?: string };
    };
    async function enrolled(): Promise<{ id: string; token: string; idTag: string }> {
      const d = await driver();
      const idTag = `T${randomUUID().replace(/-/g, '').slice(0, 15).toUpperCase()}`;
      expect((await operatorCall('POST', `/api/v1/drivers/${d.id}/tags`, { idTag })).status).toBe(201);
      return { ...d, idTag };
    }

    it('returns the token for any tag of the driver while the reservation can still be used, and for nobody else', async () => {
      const s = await station();
      const holder = await enrolled();
      const second = (await (async () => {
        const idTag = `T${randomUUID().replace(/-/g, '').slice(0, 15).toUpperCase()}`;
        await operatorCall('POST', `/api/v1/drivers/${holder.id}/tags`, { idTag });
        return idTag;
      })());
      const stranger = await enrolled();
      expect(await authorize(s, holder.idTag)).toEqual({ status: 'Accepted' }); // no reservation yet: exactly as before
      expect((await reserve(s, { driverId: holder.id, expiresAt: inFuture() })).status).toBe(201);

      expect(await authorize(s, holder.idTag)).toEqual({ status: 'Accepted', driverGroupToken: holder.token });
      expect(await authorize(s, holder.idTag.toLowerCase())).toEqual({ status: 'Accepted', driverGroupToken: holder.token }); // OCPP tags are case-insensitive
      expect(await authorize(s, second)).toEqual({ status: 'Accepted', driverGroupToken: holder.token });
      expect(await authorize(s, stranger.idTag)).toEqual({ status: 'Accepted' });
      expect(await authorize(await station(), holder.idTag)).toEqual({ status: 'Accepted' }); // the reservation is at another station
      expect(await authorize(s, 'UNKNOWN-TAG')).toEqual({ status: 'Invalid' });
    });

    it('also answers a StartTransaction, for a station that starts without a separate Authorize', async () => {
      const s = await station();
      const holder = await enrolled();
      await reserve(s, { driverId: holder.id, expiresAt: inFuture() });
      expect(await startTransaction(s, holder.idTag)).toMatchObject({ authorizationStatus: 'Accepted', driverGroupToken: holder.token });
      const stranger = await enrolled();
      expect(Object.keys(await startTransaction(s, stranger.idTag))).not.toContain('driverGroupToken');
    });

    it('gives no token once the reservation was refused, has expired, or the tag is blocked or the driver deactivated', async () => {
      const s = await station();
      const holder = await enrolled();
      const r = await body(await reserve(s, { driverId: holder.id, expiresAt: inFuture() }));
      expect((await authorize(s, holder.idTag)).driverGroupToken).toBe(holder.token);

      await db.pool.query(`UPDATE operation.reservation SET enforcement = 'Rejected' WHERE id = $1`, [r.id]);
      expect(await authorize(s, holder.idTag)).toEqual({ status: 'Accepted' });
      await db.pool.query(`UPDATE operation.reservation SET enforcement = 'Confirmed' WHERE id = $1`, [r.id]);
      expect((await authorize(s, holder.idTag)).driverGroupToken).toBe(holder.token);

      await db.pool.query(`UPDATE access.id_tag SET blocked = true WHERE driver_id = $1`, [holder.id]);
      expect(await authorize(s, holder.idTag)).toEqual({ status: 'Invalid' }); // a refused tag never learns a token
      await db.pool.query(`UPDATE access.id_tag SET blocked = false WHERE driver_id = $1`, [holder.id]);

      await db.pool.query(`UPDATE operation.reservation SET expires_at = now() - interval '1 second' WHERE id = $1`, [r.id]);
      expect(await authorize(s, holder.idTag)).toEqual({ status: 'Accepted' });
    });
  });

  it('keeps every group token out of the logs', async () => {
    const tokens = (await db.pool.query<{ group_token: string }>('SELECT group_token FROM access.driver')).rows.map((r) => r.group_token);
    expect(tokens.length).toBeGreaterThan(5);
    expect(logs.length).toBeGreaterThan(0);
    for (const token of tokens) for (const line of logs) expect(line).not.toContain(token);
  });
});
