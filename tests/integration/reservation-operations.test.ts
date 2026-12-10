import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import type { ClaimedCommand, CommandOutcomeKind, CommandState, InboundEventEnvelope } from '@csms/contracts';
import {
  applyCancelRequest,
  applyCancelResult,
  applyConsumption,
  applyExpiry,
  applyReserveResult,
  INITIAL_STATE,
  NO_CHANGE,
  type CallResult,
  type ReservationEnforcement,
  type ReservationLifecycle,
  type ReservationState,
} from '@csms/domain-reservations';
import { createLogger } from '@csms/observability';
import { DEFAULT_MIGRATIONS_DIR, insertStation, migrate, PgReservationRepository } from '@csms/persistence';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { INTERNAL_TOKEN, OPERATOR_TOKEN, startControl } from '../support/stack.js';

// ADR 0009 D2, D11, D12: reservation persistence and the operations that carry reservations to a station, Phase 5 task 4.
const LIFECYCLES: ReservationLifecycle[] = ['Active', 'Consumed', 'Cancelled', 'Expired'];
const ENFORCEMENTS: ReservationEnforcement[] = ['Pending', 'Confirmed', 'Rejected', 'Unknown', 'CancelPending', 'Cancelled'];
const key = (s: ReservationState) => `${s.lifecycle}/${s.enforcement}`;

/** Every state the domain state machine can reach, by walking all its transitions from the initial state. */
function reachableStates(): Set<string> {
  const seen = new Map<string, ReservationState>([[key(INITIAL_STATE), INITIAL_STATE]]);
  const queue = [INITIAL_STATE];
  const t0 = new Date('2027-01-01T10:00:00Z');
  const t1 = new Date('2027-01-01T12:00:00Z');
  const results: CallResult[] = ['Accepted', 'Refused', 'CallError', 'Ambiguous'];
  while (queue.length > 0) {
    const s = queue.shift()!;
    const next: ReservationState[] = [];
    const add = (t: ReservationState | typeof NO_CHANGE) => void (t !== NO_CHANGE && next.push(t));
    for (const r of results) {
      add(applyReserveResult(s, r));
      add(applyCancelResult(s, r));
    }
    for (const hold of [true, false]) add(applyCancelRequest(s, hold).next);
    for (const e of ['wireReservationId', 'inferred'] as const) add(applyConsumption(s, e).next);
    add(applyExpiry(s, t1, new Date(t0.getTime() + 3_600_000)));
    for (const n of next) {
      if (!seen.has(key(n))) {
        seen.set(key(n), n);
        queue.push(n);
      }
    }
  }
  return new Set(seen.keys());
}

describe('migration 0012 (ADR 0009)', () => {
  let db: TestDatabase;
  beforeAll(async () => void (db = await createTestDatabase({ migrate: false })));
  afterAll(async () => db.drop());
  const CONN = '11111111-1111-4111-8111-111111111111';

  async function driver(): Promise<string> {
    return ((await db.pool.query<{ id: string }>(`INSERT INTO access.driver (display_name) VALUES ('d') RETURNING id`)).rows[0]!).id;
  }
  async function reservation(station: string, over: { lifecycle?: string; enforcement?: string; session?: string | null } = {}): Promise<string> {
    const d = await driver();
    const { rows } = await db.pool.query<{ id: string }>(
      `INSERT INTO operation.reservation (request_idempotency_key, station_id, driver_id, driver_group_token, expires_at, availability_basis, lifecycle, enforcement, consumed_session_id)
       VALUES ($1, $2, $3, 'AAAAAAAAAAAAAAAAAAAA', now() + interval '1 hour', 'live', $4, $5, $6) RETURNING id`,
      [randomUUID(), station, d, over.lifecycle ?? 'Active', over.enforcement ?? 'Pending', over.session ?? null],
    );
    return rows[0]!.id;
  }
  /** A real charging session, which a Consumed reservation points at. */
  async function session(station: string): Promise<string> {
    await db.pool.query(`INSERT INTO station.connector (station_id, connector_id) VALUES ($1, 1) ON CONFLICT DO NOTHING`, [station]);
    const { rows } = await db.pool.query<{ id: string }>(
      `INSERT INTO session.charging_session (station_id, connector_id, id_tag_hash, id_tag_hint, authorization_status, started_at, meter_start_wh, start_connection_id, start_ocpp_message_id, received_at)
       VALUES ($1, 1, $2, '****', 'Accepted', now(), 1, $3, $4, now()) RETURNING id`,
      [station, 'a'.repeat(64), CONN, randomUUID().slice(0, 8)],
    );
    return rows[0]!.id;
  }
  const command = (station: string, type: string, reservationId: string | null) =>
    db.pool.query(
      `INSERT INTO operation.remote_command (request_idempotency_key, station_id, command_type, expires_at, reservation_id) VALUES ($1, $2, $3, now() + interval '1 hour', $4)`,
      [randomUUID(), station, type, reservationId],
    );

  it('keeps existing commands readable and the Phase 4 insert working', async () => {
    const files = (await readdir(DEFAULT_MIGRATIONS_DIR)).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
    const before = await mkdtemp(path.join(tmpdir(), 'mig-p5r-'));
    for (const f of files.filter((f) => f < '0012')) await writeFile(path.join(before, f), await readFile(path.join(DEFAULT_MIGRATIONS_DIR, f)));
    await migrate(db.pool, before);
    await db.pool.query(`INSERT INTO station.station (station_id) VALUES ('MIG-R')`);
    // A Phase 4 row, written by the previous release's SQL (no reservation_id column).
    await db.pool.query(
      `INSERT INTO operation.remote_command (request_idempotency_key, station_id, command_type, connector_id, expires_at, remote_start_id)
       VALUES ('old-key', 'MIG-R', 'RemoteStart', 1, now() + interval '1 hour', 5)`,
    );
    expect((await migrate(db.pool)).applied).toContain('0012_reservations.sql');
    const old = await db.pool.query('SELECT command_type, reservation_id, state FROM operation.remote_command');
    expect(old.rows).toEqual([{ command_type: 'RemoteStart', reservation_id: null, state: 'Queued' }]);
    await db.pool.query(
      `INSERT INTO operation.remote_command (request_idempotency_key, station_id, command_type, expires_at) VALUES ('old-2', 'MIG-R', 'RemoteStop', now() + interval '1 hour')`,
    );
  });

  it('only a reservation operation has a reservation, one of each per reservation, and no other command type exists', async () => {
    const r = await reservation('MIG-R');
    await expect(command('MIG-R', 'ReserveNow', null)).rejects.toThrow(/remote_command_reservation/);
    await expect(command('MIG-R', 'CancelReservation', null)).rejects.toThrow(/remote_command_reservation/);
    await expect(command('MIG-R', 'RemoteStart', r)).rejects.toThrow(/remote_command_reservation/);
    await expect(command('MIG-R', 'Reset', null)).rejects.toThrow(/remote_command_type/);
    await command('MIG-R', 'ReserveNow', r);
    await command('MIG-R', 'CancelReservation', r);
    await expect(command('MIG-R', 'ReserveNow', r)).rejects.toThrow(/remote_command_reservation_operation/);
  });

  it('allows exactly the (lifecycle, enforcement) pairs that the state machine can reach', async () => {
    const reachable = reachableStates();
    expect(reachable.size).toBeGreaterThan(8); // the walk found the machine, not an empty set
    const consumedBy = await session('MIG-R');
    for (const lifecycle of LIFECYCLES) {
      for (const enforcement of ENFORCEMENTS) {
        const insert = reservation('MIG-R', { lifecycle, enforcement, session: lifecycle === 'Consumed' ? consumedBy : null });
        if (reachable.has(`${lifecycle}/${enforcement}`)) await expect(insert, `${lifecycle}/${enforcement} must be allowed`).resolves.toBeTruthy();
        else await expect(insert, `${lifecycle}/${enforcement} must be refused`).rejects.toThrow(/reservation_state/);
      }
    }
  });

  it('a session is recorded exactly when the reservation is Consumed, and the token has the OCPP 1.6 shape', async () => {
    const used = await session('MIG-R');
    await expect(reservation('MIG-R', { lifecycle: 'Consumed', enforcement: 'Confirmed', session: null })).rejects.toThrow(/reservation_consumed/);
    await expect(reservation('MIG-R', { lifecycle: 'Active', enforcement: 'Confirmed', session: used })).rejects.toThrow(/reservation_consumed/);
    await expect(reservation('MIG-R', { lifecycle: 'Consumed', enforcement: 'Confirmed', session: used })).resolves.toBeTruthy();
    const d = await driver();
    await expect(
      db.pool.query(
        `INSERT INTO operation.reservation (request_idempotency_key, station_id, driver_id, driver_group_token, expires_at, availability_basis) VALUES ('t', 'MIG-R', $1, 'short', now(), 'live')`,
        [d],
      ),
    ).rejects.toThrow(/driver_group_token/);
  });

  it('gives each reservation its own wire id, unique per station', async () => {
    const ids = [await reservation('MIG-R'), await reservation('MIG-R'), await reservation('MIG-R')];
    const { rows } = await db.pool.query<{ wire_reservation_id: number }>('SELECT wire_reservation_id FROM operation.reservation WHERE id = ANY($1) ORDER BY wire_reservation_id', [ids]);
    expect(new Set(rows.map((r) => r.wire_reservation_id)).size).toBe(3);
    expect(rows.every((r) => Number.isInteger(r.wire_reservation_id) && r.wire_reservation_id > 0)).toBe(true);
    await expect(
      db.pool.query(`UPDATE operation.reservation SET wire_reservation_id = (SELECT wire_reservation_id FROM operation.reservation WHERE id = $2) WHERE id = $1`, [ids[0], ids[1]]),
    ).rejects.toThrow(/reservation_wire_id/);
  });
});

describe('reservation operations in Control (ADR 0009 D11, D12)', () => {
  let db: TestDatabase;
  let control: Awaited<ReturnType<typeof startControl>>;
  let reservations: PgReservationRepository;
  const logs: string[] = [];
  let n = 0;

  beforeAll(async () => {
    db = await createTestDatabase();
    const sink = new Writable({ write: (c: Buffer, _e, cb) => void (logs.push(c.toString()), cb()) });
    const logger = createLogger('test', 'trace', sink);
    // A tiny stale-dispatch threshold and match window: only the tests that call the sweep are affected by them.
    control = await startControl(db.pool, { logger, commandTimings: { staleDispatchThresholdMs: 1, matchWindowMs: 1 } });
    reservations = new PgReservationRepository(db.pool);
  });
  afterAll(async () => {
    await control.app.close();
    await db.drop();
  });

  const internal = (method: string, p: string, body?: unknown) =>
    fetch(control.url + p, {
      method,
      headers: { authorization: `Bearer ${INTERNAL_TOKEN}`, ...(body !== undefined && { 'content-type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  interface St { stationId: string; connectionId: string; epoch: number }
  /** What the gateway reports after probing the station on `connectionId` (ADR 0009 D9). */
  async function reportProbe(s: St, result: { support: string; enabled: boolean | null } | 'failed' = { support: 'Supported', enabled: null }) {
    const res = await internal('POST', `/internal/stations/${s.stationId}/reservation-capability`, {
      connectionId: s.connectionId, ocppVersion: '1.6', ocppMessageId: randomUUID(), probedAt: new Date().toISOString(),
      result: result === 'failed' ? { outcome: 'Failed', failure: 'timeout' } : { outcome: 'Observed', observation: { ...result, evidence: {} } },
    });
    expect(res.status).toBe(200);
  }
  /** A connected station. By default its capability probe succeeded on this connection, as a ReserveNow requires (D10). */
  async function station(over: { probe?: boolean } = {}): Promise<St> {
    const stationId = `RSV-${++n}`;
    await insertStation(db.pool, stationId, 'Accepted', 'hash');
    const connectionId = randomUUID();
    const res = await internal('POST', `/internal/stations/${stationId}/connectivity`, { event: 'connected', connectionId, at: new Date().toISOString() });
    const s = { stationId, connectionId, epoch: ((await res.json()) as { connectionEpoch: number }).connectionEpoch };
    if (over.probe !== false) await reportProbe(s);
    return s;
  }
  async function driver(): Promise<{ id: string; token: string }> {
    const { rows } = await db.pool.query<{ id: string; group_token: string }>(`INSERT INTO access.driver (display_name) VALUES ('Res') RETURNING id, group_token`);
    return { id: rows[0]!.id, token: rows[0]!.group_token };
  }
  /** What task 5's service will do in one transaction: the reservation, its ReserveNow command and the outbox row. */
  async function reserve(s: St, over: { expiresInMs?: number } = {}) {
    const d = await driver();
    const now = new Date();
    return reservations.withTransaction(async (tx) => {
      await tx.lockStationForReservations(s.stationId);
      const { reservation } = await tx.insertReservation(
        {
          requestIdempotencyKey: randomUUID(), stationId: s.stationId, driverId: d.id, driverGroupToken: d.token,
          expiresAt: new Date(now.getTime() + (over.expiresInMs ?? 3_600_000)).toISOString(), availabilityBasis: 'live', availabilityObservedAt: now.toISOString(),
        },
        now.toISOString(),
      );
      const { commandId } = await tx.enqueueOperation(reservation.id, 'ReserveNow', now.toISOString());
      return { reservation, commandId, token: d.token };
    });
  }
  const claimReq = (s: St, over: Partial<{ connectionEpoch: number }> = {}) => ({
    stationId: s.stationId, connectionId: s.connectionId, connectionEpoch: s.epoch, gatewayInstanceId: 'gw-1', ocppMessageId: randomUUID(), ...over,
  });
  async function claim(id: string, s: St): Promise<ClaimedCommand> {
    const res = await internal('POST', `/internal/commands/${id}/claim`, claimReq(s));
    expect(res.status).toBe(200);
    return (await res.json()) as ClaimedCommand;
  }
  const cmd = async (id: string) =>
    (await db.pool.query('SELECT state, dispatch_payload, command_type, reservation_id, expires_at FROM operation.remote_command WHERE id = $1', [id])).rows[0] as {
      state: CommandState; dispatch_payload: unknown; command_type: string; reservation_id: string | null; expires_at: Date;
    };
  const rsv = async (id: string) =>
    (await db.pool.query('SELECT lifecycle, enforcement, last_charger_status, row_version FROM operation.reservation WHERE id = $1', [id])).rows[0] as {
      lifecycle: string; enforcement: string; last_charger_status: string | null; row_version: number;
    };
  async function outcome(c: ClaimedCommand, kind: CommandOutcomeKind, s: St, over: { detail?: string; key?: string } = {}) {
    // A fixed time: a resend of the same envelope must carry the same payload, or Control refuses it as a conflicting reuse of the key.
    const env: InboundEventEnvelope = {
      schemaVersion: 1, idempotencyKey: over.key ?? `${c.commandId}:${c.attemptId}`, stationId: s.stationId, ocppVersion: '1.6', connectionId: s.connectionId,
      ocppMessageId: randomUUID().slice(0, 36), receivedAt: new Date().toISOString(), eventType: 'CommandOutcome',
      payload: { commandId: c.commandId, attemptId: c.attemptId, outcome: kind, ...(over.detail !== undefined && { detail: over.detail }), observedAt: '2030-01-01T00:00:00.000Z' },
    };
    const res = await internal('POST', '/internal/ocpp/events', env);
    expect(res.status).toBe(200);
    return ((await res.json()) as { outcome: string }).outcome;
  }
  // A remote command, to show that the reservation rules leave it alone.
  async function insertRemoteStop(s: St) {
    await db.pool.query(`INSERT INTO station.connector (station_id, connector_id) VALUES ($1, 1) ON CONFLICT DO NOTHING`, [s.stationId]);
    const sess = await db.pool.query<{ id: string }>(
      `INSERT INTO session.charging_session (station_id, connector_id, id_tag_hash, id_tag_hint, authorization_status, started_at, meter_start_wh, start_connection_id, start_ocpp_message_id, received_at)
       VALUES ($1, 1, $2, '****', 'Accepted', now(), 1, $3, 'm', now()) RETURNING id`,
      [s.stationId, 'b'.repeat(64), s.connectionId],
    );
    const { rows } = await db.pool.query<{ id: string }>(
      `INSERT INTO operation.remote_command (request_idempotency_key, station_id, command_type, session_id, dispatch_payload, expires_at)
       VALUES ($1, $2, 'RemoteStop', $3, '{"transactionId":"1"}', now() + interval '1 hour') RETURNING id`,
      [randomUUID(), s.stationId, sess.rows[0]!.id],
    );
    return rows[0]!;
  }
  const setState = async (id: string, s: ReservationState) =>
    db.pool.query('UPDATE operation.reservation SET lifecycle = $2, enforcement = $3 WHERE id = $1', [id, s.lifecycle, s.enforcement]);

  describe('repository', () => {
    it('is idempotent on the request key and gives a stable wire id', async () => {
      const s = await station();
      const d = await driver();
      const input = { requestIdempotencyKey: `k-${randomUUID()}`, stationId: s.stationId, driverId: d.id, driverGroupToken: d.token, expiresAt: '2030-01-01T00:00:00.000Z', availabilityBasis: 'live' as const, availabilityObservedAt: null };
      const a = await reservations.withTransaction((tx) => tx.insertReservation(input, '2029-12-31T00:00:00.000Z'));
      const b = await reservations.withTransaction((tx) => tx.insertReservation(input, '2029-12-31T01:00:00.000Z'));
      expect(a.created).toBe(true);
      expect(b).toEqual({ reservation: a.reservation, created: false });
      expect(a.reservation).toMatchObject({ state: INITIAL_STATE, rowVersion: 1, lastChargerStatus: null, consumedSessionId: null, driverGroupToken: d.token });
      expect(a.reservation.wireReservationId).toBeGreaterThan(0);
      const c = await reservations.withTransaction((tx) => tx.insertReservation({ ...input, requestIdempotencyKey: `k-${randomUUID()}` }, '2029-12-31T00:00:00.000Z'));
      expect(c.reservation.wireReservationId).not.toBe(a.reservation.wireReservationId);
    });

    it('enqueues one ReserveNow command and one outbox row, which carry no group token, and expires with the reservation', async () => {
      const s = await station();
      const { reservation, commandId, token } = await reserve(s);
      const c = await cmd(commandId);
      expect(c).toMatchObject({ state: 'Queued', command_type: 'ReserveNow', reservation_id: reservation.id, dispatch_payload: {} });
      expect(c.expires_at.toISOString()).toBe(reservation.expiresAt);
      const outbox = (await db.pool.query(`SELECT payload FROM messaging.outbox_event WHERE aggregate_id = $1 AND event_type = 'CommandRequested'`, [commandId])).rows;
      expect(outbox).toHaveLength(1);
      expect(outbox[0].payload).toEqual({ commandId, stationId: s.stationId, commandType: 'ReserveNow', createdAt: expect.any(String) });
      expect(JSON.stringify(outbox)).not.toContain(token);
      // A second enqueue of the same operation returns the first and writes nothing.
      const again = await reservations.withTransaction((tx) => tx.enqueueOperation(reservation.id, 'ReserveNow', new Date().toISOString()));
      expect(again).toEqual({ commandId, created: false });
      expect((await db.pool.query(`SELECT 1 FROM messaging.outbox_event WHERE aggregate_id = $1`, [commandId])).rowCount).toBe(1);
      const cancel = await reservations.withTransaction((tx) => tx.enqueueOperation(reservation.id, 'CancelReservation', new Date().toISOString()));
      expect(cancel.created).toBe(true);
      expect(cancel.commandId).not.toBe(commandId);
    });

    it('rolls the reservation back with its command when the transaction fails', async () => {
      const s = await station();
      const d = await driver();
      const before = (await db.pool.query('SELECT count(*)::int AS n FROM operation.reservation')).rows[0].n as number;
      await expect(
        reservations.withTransaction(async (tx) => {
          const { reservation } = await tx.insertReservation(
            { requestIdempotencyKey: randomUUID(), stationId: s.stationId, driverId: d.id, driverGroupToken: d.token, expiresAt: '2030-01-01T00:00:00.000Z', availabilityBasis: 'live', availabilityObservedAt: null },
            new Date().toISOString(),
          );
          await tx.enqueueOperation(reservation.id, 'ReserveNow', new Date().toISOString());
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      expect((await db.pool.query('SELECT count(*)::int AS n FROM operation.reservation')).rows[0].n).toBe(before);
    });

    it('lists a driver\'s open reservations, newest first, and not the finished ones', async () => {
      const s = await station();
      const d = await driver();
      const make = async (state: ReservationState) => {
        const { reservation } = await reservations.withTransaction((tx) =>
          tx.insertReservation({ requestIdempotencyKey: randomUUID(), stationId: s.stationId, driverId: d.id, driverGroupToken: d.token, expiresAt: '2030-01-01T00:00:00.000Z', availabilityBasis: 'live', availabilityObservedAt: null }, new Date().toISOString()),
        );
        if (key(state) !== key(INITIAL_STATE)) await setState(reservation.id, state);
        return reservation.id;
      };
      const open = [await make({ lifecycle: 'Active', enforcement: 'Pending' }), await make({ lifecycle: 'Cancelled', enforcement: 'CancelPending' }), await make({ lifecycle: 'Cancelled', enforcement: 'Unknown' })];
      await make({ lifecycle: 'Cancelled', enforcement: 'Cancelled' });
      await make({ lifecycle: 'Cancelled', enforcement: 'Rejected' });
      await make({ lifecycle: 'Expired', enforcement: 'Cancelled' });
      const listed = await reservations.withTransaction((tx) => tx.listOpenForDriver(d.id));
      expect(listed.map((r) => r.id).sort()).toEqual([...open].sort());
    });

    it('changes state only with the version that was read (L2), and reports an unknown station for the lock', async () => {
      const s = await station();
      const { reservation } = await reserve(s);
      const next = { lifecycle: 'Active' as const, enforcement: 'Confirmed' as const };
      expect(await reservations.withTransaction((tx) => tx.setState(reservation.id, next, 99, new Date().toISOString()))).toBe(false);
      expect(await reservations.withTransaction((tx) => tx.setState(reservation.id, next, reservation.rowVersion, new Date().toISOString()))).toBe(true);
      expect(await reservations.withTransaction((tx) => tx.setState(reservation.id, next, reservation.rowVersion, new Date().toISOString()))).toBe(false);
      expect((await rsv(reservation.id)).row_version).toBe(2);
      expect(await reservations.withTransaction((tx) => tx.lockStationForReservations('NO-SUCH'))).toBe(false);
      expect(await reservations.withTransaction((tx) => tx.lockStationForReservations(s.stationId))).toBe(true);
    });
  });

  describe('fenced claim', () => {
    it('hands the owning gateway the wire id, the group token and the expiry, once, and scrubs nothing it never held', async () => {
      const s = await station();
      const { reservation, commandId, token } = await reserve(s);
      const claimed = await claim(commandId, s);
      expect(claimed).toMatchObject({
        commandId, stationId: s.stationId, commandType: 'ReserveNow', idTag: null, connectorId: null, evseId: null, transactionId: null,
        reservation: { wireReservationId: reservation.wireReservationId, driverGroupToken: token, expiresAt: reservation.expiresAt },
      });
      expect((await cmd(commandId)).state).toBe('Dispatched');
      expect((await db.pool.query('SELECT 1 FROM operation.command_attempt WHERE command_id = $1', [commandId])).rowCount).toBe(1);
      // The command is claimed once.
      const second = await internal('POST', `/internal/commands/${commandId}/claim`, claimReq(s));
      expect(second.status).toBe(409);
      expect(await second.json()).toMatchObject({ error: { code: 'not_claimable' } });
      // The reservation stays Pending until the charger answers.
      expect(await rsv(reservation.id)).toMatchObject({ lifecycle: 'Active', enforcement: 'Pending' });
    });

    it('fences a stale connection or epoch and writes nothing', async () => {
      const s = await station();
      const { commandId } = await reserve(s);
      const stale = await internal('POST', `/internal/commands/${commandId}/claim`, claimReq(s, { connectionEpoch: s.epoch - 1 || 99 }));
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ error: { code: 'fenced' } });
      expect((await cmd(commandId)).state).toBe('Queued');
      expect((await db.pool.query('SELECT 1 FROM operation.command_attempt WHERE command_id = $1', [commandId])).rowCount).toBe(0);
    });

    it('never claims a ReserveNow for a reservation that is no longer Active and Pending', async () => {
      for (const state of [
        { lifecycle: 'Cancelled', enforcement: 'Cancelled' }, { lifecycle: 'Expired', enforcement: 'Cancelled' },
        { lifecycle: 'Active', enforcement: 'Confirmed' }, { lifecycle: 'Active', enforcement: 'Rejected' }, { lifecycle: 'Active', enforcement: 'Unknown' },
      ] as const) {
        const s = await station();
        const { reservation, commandId } = await reserve(s);
        await setState(reservation.id, state);
        const res = await internal('POST', `/internal/commands/${commandId}/claim`, claimReq(s));
        expect(res.status, key(state)).toBe(409);
        expect(await res.json()).toMatchObject({ error: { code: 'not_claimable' } });
        expect((await cmd(commandId)).state).toBe('Queued');
        expect((await db.pool.query('SELECT 1 FROM operation.command_attempt WHERE command_id = $1', [commandId])).rowCount).toBe(0);
      }
    });

    it('claims a CancelReservation only once the reservation was cancelled or has expired', async () => {
      const s = await station();
      const { reservation } = await reserve(s);
      const { commandId } = await reservations.withTransaction((tx) => tx.enqueueOperation(reservation.id, 'CancelReservation', new Date().toISOString()));
      expect((await internal('POST', `/internal/commands/${commandId}/claim`, claimReq(s))).status).toBe(409); // still Active
      await setState(reservation.id, { lifecycle: 'Cancelled', enforcement: 'CancelPending' });
      const claimed = await claim(commandId, s);
      expect(claimed).toMatchObject({ commandType: 'CancelReservation', reservation: { wireReservationId: reservation.wireReservationId } });
    });

    it('a remote command claim has no reservation block', async () => {
      const s = await station();
      const res = await internal('POST', `/internal/commands/${(await insertRemoteStop(s)).id}/claim`, claimReq(s));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ commandType: 'RemoteStop', reservation: null });
    });
  });

  describe('capability gate on ReserveNow (ADR 0009 D10)', () => {
    const claimRes = (id: string, s: St) => internal('POST', `/internal/commands/${id}/claim`, claimReq(s));
    const queuedFor = async (stationId: string) =>
      ((await (await internal('GET', `/internal/stations/${stationId}/commands?state=Queued`)).json()) as { items: Array<{ id: string }> }).items.map((i) => i.id);
    /** The same station on a new connection, as after a reconnect: new connection id, bumped epoch, no probe yet. */
    async function reconnect(s: St): Promise<St> {
      const connectionId = randomUUID();
      const res = await internal('POST', `/internal/stations/${s.stationId}/connectivity`, { event: 'connected', connectionId, at: new Date(Date.now() + 1_000).toISOString() });
      return { stationId: s.stationId, connectionId, epoch: ((await res.json()) as { connectionEpoch: number }).connectionEpoch };
    }

    it('holds a ReserveNow until a probe succeeded on this connection, changing nothing, then lets it through', async () => {
      const s = await station({ probe: false });
      const { reservation, commandId } = await reserve(s);
      const held = await claimRes(commandId, s);
      expect(held.status).toBe(409);
      expect(await held.json()).toMatchObject({ error: { code: 'capability_pending' } });
      expect((await cmd(commandId)).state).toBe('Queued');
      expect((await db.pool.query('SELECT 1 FROM operation.command_attempt WHERE command_id = $1', [commandId])).rowCount).toBe(0);
      expect(await rsv(reservation.id)).toMatchObject({ lifecycle: 'Active', enforcement: 'Pending', last_charger_status: null });
      expect(await queuedFor(s.stationId)).toContain(commandId); // still offered after a reconnect
      await reportProbe(s);
      expect(await claim(commandId, s)).toMatchObject({ commandType: 'ReserveNow' });
    });

    it('a probe on an earlier connection does not count: after a reconnect the station is probed again first', async () => {
      const first = await station(); // probed on its first connection
      const { commandId } = await reserve(first);
      const second = await reconnect(first);
      expect(second.epoch).toBeGreaterThan(first.epoch);
      expect(await (await claimRes(commandId, second)).json()).toMatchObject({ error: { code: 'capability_pending' } });
      await reportProbe(second);
      expect(await claim(commandId, second)).toMatchObject({ commandType: 'ReserveNow' });
    });

    it('a failed probe on the new connection keeps the work pending, and the last observation is not trusted for it', async () => {
      const first = await station();
      const { commandId } = await reserve(first);
      const second = await reconnect(first);
      await reportProbe(second, 'failed');
      expect(await (await claimRes(commandId, second)).json()).toMatchObject({ error: { code: 'capability_pending' } });
      expect((await cmd(commandId)).state).toBe('Queued');
    });

    it('an observation that says Unknown is not a verdict: the work stays pending', async () => {
      const s = await station({ probe: false });
      const { commandId } = await reserve(s);
      await reportProbe(s, { support: 'Unknown', enabled: null });
      expect(await (await claimRes(commandId, s)).json()).toMatchObject({ error: { code: 'capability_pending' } });
    });

    it.each([
      ['Unsupported', { support: 'Unsupported', enabled: null }],
      ['Supported but disabled', { support: 'Supported', enabled: false }],
    ])('%s after the reconnect: the reservation is Rejected without any CALL, and the work is not offered again', async (_label, verdict) => {
      const first = await station();
      const { reservation, commandId } = await reserve(first);
      const second = await reconnect(first);
      await reportProbe(second, verdict);
      const res = await claimRes(commandId, second);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: { code: 'not_claimable' } });
      expect(await rsv(reservation.id)).toMatchObject({ lifecycle: 'Active', enforcement: 'Rejected', last_charger_status: 'NotSupported' });
      expect((await cmd(commandId)).state).toBe('Failed');
      expect((await db.pool.query('SELECT 1 FROM operation.command_attempt WHERE command_id = $1', [commandId])).rowCount).toBe(0); // nothing was claimed or sent
      expect(await queuedFor(second.stationId)).not.toContain(commandId);
      expect(await (await claimRes(commandId, second)).json()).toMatchObject({ error: { code: 'not_claimable' } }); // and a repeat changes nothing
      expect(await rsv(reservation.id)).toMatchObject({ enforcement: 'Rejected', last_charger_status: 'NotSupported' });
    });

    it('does not gate a CancelReservation or a remote command', async () => {
      const s = await station({ probe: false });
      const { reservation } = await reserve(s);
      await db.pool.query(`UPDATE operation.reservation SET lifecycle = 'Cancelled', enforcement = 'CancelPending' WHERE id = $1`, [reservation.id]);
      const { commandId } = await reservations.withTransaction((tx) => tx.enqueueOperation(reservation.id, 'CancelReservation', new Date().toISOString()));
      expect(await claim(commandId, s)).toMatchObject({ commandType: 'CancelReservation' });
    });
  });

  describe('outcomes settle the reservation (ADR 0009 D11, D12)', () => {
    it.each([
      ['Accepted', undefined, 'Completed', 'Active', 'Confirmed', 'Accepted'],
      ['Rejected', 'Faulted', 'Rejected', 'Active', 'Rejected', 'Faulted'],
      ['Rejected', 'Occupied', 'Rejected', 'Active', 'Rejected', 'Occupied'],
      ['Rejected', 'Rejected', 'Rejected', 'Active', 'Rejected', 'Rejected'],
      ['Rejected', 'Unavailable', 'Rejected', 'Active', 'Rejected', 'Unavailable'],
      ['CallError', 'NotSupported', 'Failed', 'Active', 'Rejected', 'CallError'],
      ['Timeout', undefined, 'Indeterminate', 'Active', 'Unknown', 'Timeout'],
      ['ConnectionLost', undefined, 'Indeterminate', 'Active', 'Unknown', 'ConnectionLost'],
      ['InvalidResponse', 'schema_violation', 'Indeterminate', 'Active', 'Unknown', 'InvalidResponse'],
    ] as const)('ReserveNow %s %s: command %s, reservation %s/%s, status %s', async (kind, detail, cmdState, lifecycle, enforcement, status) => {
      const s = await station();
      const { reservation, commandId } = await reserve(s);
      const claimed = await claim(commandId, s);
      expect(await outcome(claimed, kind, s, detail === undefined ? {} : { detail })).toBe('applied');
      expect((await cmd(commandId)).state).toBe(cmdState);
      expect(await rsv(reservation.id)).toMatchObject({ lifecycle, enforcement, last_charger_status: status });
    });

    it('stores a refusal as plain Rejected when the station\'s word is not one of the known statuses', async () => {
      const s = await station();
      const { reservation, commandId } = await reserve(s);
      await outcome(await claim(commandId, s), 'Rejected', s, { detail: 'free text from a station <script>' });
      expect(await rsv(reservation.id)).toMatchObject({ enforcement: 'Rejected', last_charger_status: 'Rejected' });
    });

    it('a duplicate delivery changes nothing, and a second outcome for the attempt is evidence only', async () => {
      const s = await station();
      const { reservation, commandId } = await reserve(s);
      const claimed = await claim(commandId, s);
      expect(await outcome(claimed, 'Accepted', s)).toBe('applied');
      const before = await rsv(reservation.id);
      expect(await outcome(claimed, 'Accepted', s)).toBe('duplicate'); // same idempotency key
      // A different envelope for the same attempt (a late Timeout) cannot undo the acceptance.
      expect(await outcome(claimed, 'Timeout', s, { key: `late-${randomUUID()}` })).toBe('duplicate');
      expect(await rsv(reservation.id)).toEqual(before);
      expect((await cmd(commandId)).state).toBe('Completed');
    });

    it('an attempt is answered once: a second, different answer for it is evidence only and does not settle the reservation', async () => {
      const s = await station();
      const { reservation, commandId } = await reserve(s);
      const claimed = await claim(commandId, s);
      expect(await outcome(claimed, 'Timeout', s)).toBe('applied');
      expect(await rsv(reservation.id)).toMatchObject({ enforcement: 'Unknown', last_charger_status: 'Timeout' });
      // The same attempt, another envelope, a different answer. Only a later answer for an UNANSWERED attempt (the stale
      // sweep case below) settles an Unknown reservation.
      expect(await outcome(claimed, 'Accepted', s, { key: `again-${randomUUID()}` })).toBe('duplicate');
      expect(await rsv(reservation.id)).toMatchObject({ enforcement: 'Unknown', last_charger_status: 'Timeout' });
      expect((await cmd(commandId)).state).toBe('Indeterminate');
      expect((await db.pool.query('SELECT outcome FROM operation.command_attempt WHERE command_id = $1', [commandId])).rows).toEqual([{ outcome: 'Timeout' }]);
    });

    it('a reservation that was already consumed or has expired ignores the answer, and the command still records it', async () => {
      for (const state of [{ lifecycle: 'Expired', enforcement: 'Cancelled' }, { lifecycle: 'Cancelled', enforcement: 'Cancelled' }] as const) {
        const s = await station();
        const { reservation, commandId } = await reserve(s);
        const claimed = await claim(commandId, s);
        await setState(reservation.id, state);
        await outcome(claimed, 'Accepted', s);
        expect(await rsv(reservation.id)).toMatchObject({ lifecycle: state.lifecycle, enforcement: state.enforcement, last_charger_status: null });
        expect((await cmd(commandId)).state).toBe('Completed');
      }
    });

    it('a ReserveNow the station refused while a cancellation was pending closes the cancellation', async () => {
      const s = await station();
      const { reservation, commandId } = await reserve(s);
      const claimed = await claim(commandId, s);
      await setState(reservation.id, { lifecycle: 'Cancelled', enforcement: 'CancelPending' });
      await outcome(claimed, 'Rejected', s, { detail: 'Occupied' });
      expect(await rsv(reservation.id)).toMatchObject({ lifecycle: 'Cancelled', enforcement: 'Cancelled' });
    });

    it.each([
      ['Accepted', 'Cancelled', 'Cancelled', 'Completed'],
      ['Rejected', 'Cancelled', 'Confirmed', 'Rejected'],
      ['CallError', 'Cancelled', 'Confirmed', 'Failed'],
      ['Timeout', 'Cancelled', 'Unknown', 'Indeterminate'],
    ] as const)('CancelReservation %s leaves lifecycle %s and enforcement %s (command %s)', async (kind, lifecycle, enforcement, cmdState) => {
      const s = await station();
      const { reservation } = await reserve(s);
      await setState(reservation.id, { lifecycle: 'Cancelled', enforcement: 'CancelPending' });
      const { commandId } = await reservations.withTransaction((tx) => tx.enqueueOperation(reservation.id, 'CancelReservation', new Date().toISOString()));
      await outcome(await claim(commandId, s), kind, s);
      expect(await rsv(reservation.id)).toMatchObject({ lifecycle, enforcement });
      expect((await cmd(commandId)).state).toBe(cmdState);
    });

    it('the stale-dispatch sweep marks a claimed ReserveNow that was never answered as Unknown, and a late answer then settles it', async () => {
      const s = await station();
      const { reservation, commandId } = await reserve(s);
      const claimed = await claim(commandId, s);
      await new Promise((r) => setTimeout(r, 20));
      const swept = await internal('POST', '/internal/commands/sweep');
      expect(swept.status).toBe(200);
      expect((await cmd(commandId)).state).toBe('Indeterminate');
      expect(await rsv(reservation.id)).toMatchObject({ lifecycle: 'Active', enforcement: 'Unknown', last_charger_status: 'Timeout' });
      // The real answer arrives late: the command and the reservation both settle.
      expect(await outcome(claimed, 'Accepted', s)).toBe('applied');
      expect((await cmd(commandId)).state).toBe('Completed');
      expect(await rsv(reservation.id)).toMatchObject({ lifecycle: 'Active', enforcement: 'Confirmed', last_charger_status: 'Accepted' });
    });

    it('the match-window sweep never fails a reservation operation, however old, but still fails a remote command', async () => {
      const s = await station();
      const { reservation, commandId } = await reserve(s);
      await claim(commandId, s);
      const stop = await insertRemoteStop(s);
      await outcome(await claim(stop.id, s), 'Accepted', s);
      await new Promise((r) => setTimeout(r, 20));
      await internal('POST', '/internal/commands/sweep');
      await internal('POST', '/internal/commands/sweep');
      expect((await cmd(commandId)).state).toBe('Indeterminate'); // not Failed: the charger may still answer
      expect(await rsv(reservation.id)).toMatchObject({ enforcement: 'Unknown' });
      expect((await cmd(stop.id)).state).toBe('Failed'); // Phase 4 behaviour, unchanged
    });

    it('the sweep leaves an accepted ReserveNow Completed: there is no observation to wait for', async () => {
      const s = await station();
      const { reservation, commandId } = await reserve(s);
      await outcome(await claim(commandId, s), 'Accepted', s);
      await new Promise((r) => setTimeout(r, 20));
      await internal('POST', '/internal/commands/sweep');
      expect((await cmd(commandId)).state).toBe('Completed');
      expect(await rsv(reservation.id)).toMatchObject({ enforcement: 'Confirmed' });
    });

    it('a remote command keeps its own rule: Accepted waits for an observation, and no reservation is touched', async () => {
      const s = await station();
      const before = (await db.pool.query('SELECT count(*)::int AS n FROM operation.reservation')).rows[0].n as number;
      const stop = await insertRemoteStop(s);
      await outcome(await claim(stop.id, s), 'Accepted', s);
      expect((await cmd(stop.id)).state).toBe('Acknowledged');
      expect((await db.pool.query('SELECT count(*)::int AS n FROM operation.reservation')).rows[0].n).toBe(before);
    });
  });

  describe('operators and secrets', () => {
    it('shows reservation commands in the command list by type, with no group token', async () => {
      const s = await station();
      const { commandId, token } = await reserve(s);
      const claimed = await claim(commandId, s);
      await outcome(claimed, 'Accepted', s);
      const res = await fetch(`${control.url}/api/v1/commands?stationId=${s.stationId}`, { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } });
      const body = (await res.json()) as { items: Array<{ id: string; commandType: string; state: string }> };
      expect(body.items).toEqual([expect.objectContaining({ id: commandId, commandType: 'ReserveNow', state: 'Completed' })]);
      expect(JSON.stringify(body)).not.toContain(token);
      const internalView = await (await internal('GET', `/internal/commands/${commandId}`)).json();
      expect(JSON.stringify(internalView)).not.toContain(token);
    });

    it('the group token appears nowhere but the claim response: not in commands, attempts, outbox, or logs', async () => {
      const s = await station();
      const { commandId, token } = await reserve(s);
      await outcome(await claim(commandId, s), 'Rejected', s, { detail: 'Occupied' });
      for (const table of ['operation.remote_command', 'operation.command_attempt', 'messaging.outbox_event', 'messaging.inbox']) {
        const { rows } = await db.pool.query(`SELECT row_to_json(t)::text AS j FROM ${table} t`);
        expect(rows.map((r) => r.j).join(''), table).not.toContain(token);
      }
      expect(logs.join('')).not.toContain(token);
    });
  });
});
