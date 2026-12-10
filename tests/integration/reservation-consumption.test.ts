import { Writable } from 'node:stream';
import type { SessionView } from '@csms/contracts';
import { createLogger } from '@csms/observability';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { reservationWorld, type ReservationWorld } from '../support/reservations.js';
import { startControl } from '../support/stack.js';

// Phase 5 task 7 (ADR 0009 D13, D14): a session that starts for a driver consumes the reservation the driver holds at the
// station, in the same transaction that creates the session, under the station lock. Real PostgreSQL, no gateway.
describe('a started session consumes the driver reservation (ADR 0009 D13)', () => {
  let db: TestDatabase;
  let control: Awaited<ReturnType<typeof startControl>>;
  let w: ReservationWorld;
  const logs: string[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    const logger = createLogger('test', 'trace', new Writable({ write: (c: Buffer, _e, cb) => void (logs.push(c.toString()), cb()) }));
    control = await startControl(db.pool, { logger, reservations: { enabled: true } });
    w = reservationWorld(db, control.url);
  });
  afterAll(async () => {
    await control.app.close();
    await db.drop();
  });

  const reservationRow = async (id: string) =>
    (await db.pool.query<{ lifecycle: string; enforcement: string; consumed_session_id: string | null }>(
      'SELECT lifecycle, enforcement, consumed_session_id FROM operation.reservation WHERE id = $1', [id],
    )).rows[0]!;
  const sessionView = async (id: string) => (await (await w.operator('GET', `/api/v1/sessions/${id}`)).json()) as SessionView;
  const evidenceRow = async (connectionId: string) =>
    (await db.pool.query<{ consumed_at: Date | null; consumed_session_id: string | null }>(
      'SELECT consumed_at, consumed_session_id FROM access.authorization_evidence WHERE connection_id = $1 ORDER BY authorized_at', [connectionId],
    )).rows;

  describe('OCPP 1.6 StartTransaction', () => {
    it('consumes the reservation named by the station and links session, driver and reservation', async () => {
      const s = await w.station();
      const d = await w.driver();
      const r = await w.reserve(s.stationId, d.id);
      await w.confirm(r.id);
      const start = await w.startTransaction(s, d.idTags[0]!, { reservationId: r.wireReservationId });
      expect(start.authorizationStatus).toBe('Accepted');

      const session = await w.sessionRow('station_id = $1 AND transaction_id = $2', [s.stationId, start.transactionId]);
      expect(session).toMatchObject({ driver_id: d.id, csms_reservation_id: r.id });
      expect(await reservationRow(r.id)).toEqual({ lifecycle: 'Consumed', enforcement: 'Confirmed', consumed_session_id: session.id });
      expect((await sessionView(session.id)).reservationId).toBe(r.id);
      expect((await w.reservation(r.id))).toMatchObject({ lifecycle: 'Consumed', consumedSessionId: session.id });
      // The slot is now the session's, and the reservation holds none: nobody counts twice.
      expect(await w.capacity(s.stationId)).toMatchObject({ occupied: 1, reserved: 0, remaining: 1 });
    });

    it('infers the driver\'s single reservation when the station sends no reservation id', async () => {
      const s = await w.station();
      const d = await w.driver();
      const r = await w.reserve(s.stationId, d.id);
      await w.confirm(r.id);
      const start = await w.startTransaction(s, d.idTags[0]!);
      const session = await w.sessionRow('station_id = $1 AND transaction_id = $2', [s.stationId, start.transactionId]);
      expect(session).toMatchObject({ driver_id: d.id, csms_reservation_id: r.id });
      expect((await reservationRow(r.id)).lifecycle).toBe('Consumed');
    });

    it('any tag of the driver uses it, and a reservation that was never sent is closed with its ReserveNow abandoned', async () => {
      const s = await w.station();
      const d = await w.driver({ tags: 2 });
      const r = await w.reserve(s.stationId, d.id); // still Pending: the station never saw it
      expect((await w.reserveNowCommand(r.id)).state).toBe('Queued');
      await w.startTransaction(s, d.idTags[1]!);
      expect(await reservationRow(r.id)).toMatchObject({ lifecycle: 'Consumed', enforcement: 'Cancelled' });
      expect((await w.reserveNowCommand(r.id)).state).toBe('Failed');
      expect(await w.count('SELECT count(*) AS c FROM operation.command_attempt WHERE command_id = $1', [(await w.reserveNowCommand(r.id)).id])).toBe(0);
    });

    it('an unknown outcome is settled by the wire id: Unknown becomes Confirmed, an inferred match leaves it Unknown', async () => {
      const s = await w.station();
      const [a, b] = [await w.driver(), await w.driver()];
      const ra = await w.reserve(s.stationId, a.id);
      const rb = await w.reserve(s.stationId, b.id);
      await w.setEnforcement(ra.id, 'Unknown');
      await w.setEnforcement(rb.id, 'Unknown');
      await w.startTransaction(s, a.idTags[0]!, { reservationId: ra.wireReservationId, connectorId: 1 });
      await w.startTransaction(s, b.idTags[0]!, { connectorId: 2 });
      expect(await reservationRow(ra.id)).toMatchObject({ lifecycle: 'Consumed', enforcement: 'Confirmed' });
      expect(await reservationRow(rb.id)).toMatchObject({ lifecycle: 'Consumed', enforcement: 'Unknown' });
    });

    it('consumes nothing, and still starts the session, for another driver\'s reservation id, an unknown id, or a driver with none', async () => {
      const s = await w.station();
      const [holder, other, nobody] = [await w.driver(), await w.driver(), await w.driver()];
      const r = await w.reserve(s.stationId, holder.id);
      await w.confirm(r.id);

      const wrongDriver = await w.startTransaction(s, other.idTags[0]!, { reservationId: r.wireReservationId, connectorId: 1 });
      expect(wrongDriver.authorizationStatus).toBe('Accepted');
      expect((await w.sessionRow('station_id = $1 AND transaction_id = $2', [s.stationId, wrongDriver.transactionId])).csms_reservation_id).toBeNull();
      await w.startTransaction(s, other.idTags[0]!, { reservationId: 987_654, connectorId: 2 });
      const none = await w.startTransaction(s, nobody.idTags[0]!, { connectorId: 2 });
      expect((await w.sessionRow('station_id = $1 AND transaction_id = $2', [s.stationId, none.transactionId])).driver_id).toBe(nobody.id);

      expect(await reservationRow(r.id)).toMatchObject({ lifecycle: 'Active', enforcement: 'Confirmed', consumed_session_id: null });
    });

    it('a tag that is not accepted consumes nothing, whoever it belongs to', async () => {
      const s = await w.station();
      const d = await w.driver();
      const r = await w.reserve(s.stationId, d.id);
      await w.confirm(r.id);
      await w.operator('GET', '/api/v1/drivers'); // keep the API warm; the block below is the point
      await db.pool.query('UPDATE access.id_tag SET blocked = true WHERE driver_id = $1', [d.id]);
      const start = await w.startTransaction(s, d.idTags[0]!, { reservationId: r.wireReservationId });
      expect(start.authorizationStatus).toBe('Invalid');
      expect((await w.sessionRow('station_id = $1 AND transaction_id = $2', [s.stationId, start.transactionId])).driver_id).toBeNull();
      expect((await reservationRow(r.id)).lifecycle).toBe('Active');
    });

    it('does not use a reservation that is cancelling, expired, or at another station', async () => {
      const s = await w.station();
      const elsewhere = await w.station();
      const [a, b, c] = [await w.driver(), await w.driver(), await w.driver()];
      const cancelling = await w.reserve(s.stationId, a.id);
      await db.pool.query(`UPDATE operation.reservation SET lifecycle = 'Cancelled', enforcement = 'CancelPending' WHERE id = $1`, [cancelling.id]);
      const expired = await w.reserve(s.stationId, b.id);
      await db.pool.query(`UPDATE operation.reservation SET expires_at = now() - interval '1 second' WHERE id = $1`, [expired.id]);
      const remote = await w.reserve(elsewhere.stationId, c.id);
      await w.startTransaction(s, a.idTags[0]!, { reservationId: cancelling.wireReservationId, connectorId: 1 });
      await w.startTransaction(s, b.idTags[0]!, { reservationId: expired.wireReservationId, connectorId: 2 });
      await w.startTransaction(s, c.idTags[0]!, { connectorId: 1 });
      expect(await reservationRow(cancelling.id)).toMatchObject({ lifecycle: 'Cancelled', enforcement: 'CancelPending' });
      expect((await reservationRow(expired.id)).consumed_session_id).toBeNull();
      expect((await reservationRow(remote.id)).consumed_session_id).toBeNull();
    });

    it('never guesses between two reservations of one driver', async () => {
      const s = await w.station();
      const d = await w.driver();
      const first = await w.reserve(s.stationId, d.id);
      // The API allows one per driver; two can only come from data written another way. They must not be guessed between.
      await db.pool.query(
        `INSERT INTO operation.reservation (request_idempotency_key, station_id, driver_id, driver_group_token, expires_at, availability_basis)
         SELECT 'second-' || id::text, station_id, driver_id, driver_group_token, expires_at, 'live' FROM operation.reservation WHERE id = $1`, [first.id],
      );
      await w.startTransaction(s, d.idTags[0]!);
      expect(await w.count(`SELECT count(*) AS c FROM operation.reservation WHERE driver_id = $1 AND lifecycle = 'Consumed'`, [d.id])).toBe(0);
    });

    it('a resend of the start returns the same session and consumes nothing a second time', async () => {
      const s = await w.station();
      const d = await w.driver();
      const r = await w.reserve(s.stationId, d.id);
      const body = {
        stationId: s.stationId, ocppVersion: '1.6', connectionId: s.connectionId, receivedAt: new Date().toISOString(), connectorId: 1,
        idTag: d.idTags[0], meterStartWh: 5, timestamp: new Date().toISOString(), reservationId: r.wireReservationId,
      };
      const a = await (await w.internal('POST', '/internal/ocpp/start-transaction', { ...body, ocppMessageId: 'one' })).json() as { transactionId: number };
      const b = await (await w.internal('POST', '/internal/ocpp/start-transaction', { ...body, ocppMessageId: 'two' })).json() as { transactionId: number };
      expect(b.transactionId).toBe(a.transactionId);
      expect(await w.count('SELECT count(*) AS c FROM session.charging_session WHERE csms_reservation_id = $1', [r.id])).toBe(1);
      expect(await reservationRow(r.id)).toMatchObject({ lifecycle: 'Consumed' });
    });

    it('two starts of one driver at once consume the reservation exactly once', async () => {
      const s = await w.station({ slots: 3 });
      const d = await w.driver();
      const r = await w.reserve(s.stationId, d.id);
      await w.confirm(r.id);
      await Promise.all([1, 2, 3].map((connectorId) => w.startTransaction(s, d.idTags[0]!, { connectorId })));
      expect(await w.count('SELECT count(*) AS c FROM session.charging_session WHERE csms_reservation_id = $1', [r.id])).toBe(1);
      expect(await w.count('SELECT count(*) AS c FROM session.charging_session WHERE station_id = $1 AND driver_id = $2', [s.stationId, d.id])).toBe(3);
      expect((await reservationRow(r.id)).lifecycle).toBe('Consumed');
    });
  });

  describe('OCPP 2.0.1 TransactionEvent Started', () => {
    it('consumes the reservation named by the station when the idToken is accepted', async () => {
      const s = await w.station({ protocol: '2.0.1' });
      const d = await w.driver();
      const r = await w.reserve(s.stationId, d.id);
      await w.confirm(r.id);
      const start = await w.started(s, { idToken: d.idTags[0]!, reservationId: r.wireReservationId });
      expect(start.authorizationStatus).toBe('Accepted');
      const session = await w.sessionRow('station_id = $1 AND external_transaction_id = $2', [s.stationId, start.transactionId]);
      expect(session).toMatchObject({ driver_id: d.id, csms_reservation_id: r.id });
      expect(await reservationRow(r.id)).toMatchObject({ lifecycle: 'Consumed', enforcement: 'Confirmed' });
      expect((await sessionView(session.id)).reservationId).toBe(r.id);
    });

    it('infers the driver\'s reservation from the token when the station sends no reservation id', async () => {
      const s = await w.station({ protocol: '2.0.1' });
      const d = await w.driver();
      const r = await w.reserve(s.stationId, d.id);
      await w.confirm(r.id);
      await w.started(s, { idToken: d.idTags[0]! });
      expect((await reservationRow(r.id)).lifecycle).toBe('Consumed');
    });

    describe('without an idToken: an earlier Authorize on the same connection (ADR 0009 D7)', () => {
      it('identifies the driver, the reservation is consumed and the authorization is used up', async () => {
        const s = await w.station({ protocol: '2.0.1' });
        const d = await w.driver();
        const r = await w.reserve(s.stationId, d.id);
        await w.confirm(r.id);
        expect((await w.authorize(s, d.idTags[0]!)).driverGroupToken).toBe(d.token);
        const start = await w.started(s, { idToken: null });
        const session = await w.sessionRow('station_id = $1 AND external_transaction_id = $2', [s.stationId, start.transactionId]);
        expect(session).toMatchObject({ driver_id: d.id, csms_reservation_id: r.id });
        expect((await reservationRow(r.id)).lifecycle).toBe('Consumed');
        const [evidence] = await evidenceRow(s.connectionId);
        expect(evidence).toMatchObject({ consumed_session_id: session.id });
        expect(evidence!.consumed_at).not.toBeNull();
        // The authorization identified one start. A second tokenless start has nothing to go on.
        const again = await w.started(s, { idToken: null, evseId: 2 });
        expect((await w.sessionRow('station_id = $1 AND external_transaction_id = $2', [s.stationId, again.transactionId])).driver_id).toBeNull();
      });

      it('is used up even when the driver has no reservation', async () => {
        const s = await w.station({ protocol: '2.0.1' });
        const d = await w.driver();
        await w.authorize(s, d.idTags[0]!);
        const start = await w.started(s, { idToken: null });
        const session = await w.sessionRow('station_id = $1 AND external_transaction_id = $2', [s.stationId, start.transactionId]);
        expect(session).toMatchObject({ driver_id: d.id, csms_reservation_id: null });
        expect((await evidenceRow(s.connectionId))[0]!.consumed_session_id).toBe(session.id);
      });

      it('with two authorizations on the connection resolves nobody, consumes nothing and keeps both', async () => {
        const s = await w.station({ protocol: '2.0.1' });
        const [a, b] = [await w.driver(), await w.driver()];
        const r = await w.reserve(s.stationId, a.id);
        await w.confirm(r.id);
        await w.authorize(s, a.idTags[0]!);
        await w.authorize(s, b.idTags[0]!);
        const start = await w.started(s, { idToken: null, reservationId: r.wireReservationId });
        expect((await w.sessionRow('station_id = $1 AND external_transaction_id = $2', [s.stationId, start.transactionId])).driver_id).toBeNull();
        expect((await reservationRow(r.id)).lifecycle).toBe('Active');
        expect((await evidenceRow(s.connectionId)).every((e) => e.consumed_at === null)).toBe(true);
      });

      it('ignores an authorization from another connection, an expired one, and one closed by a disconnect', async () => {
        const s = await w.station({ protocol: '2.0.1' });
        const d = await w.driver();
        const r = await w.reserve(s.stationId, d.id);
        await w.confirm(r.id);
        await w.authorize(s, d.idTags[0]!, { connectionId: '99999999-9999-4999-8999-999999999999' });
        await w.started(s, { idToken: null });
        expect((await reservationRow(r.id)).lifecycle).toBe('Active');

        await w.authorize(s, d.idTags[0]!);
        await db.pool.query(`UPDATE access.authorization_evidence SET expires_at = now() + interval '1 millisecond', authorized_at = now() - interval '1 hour' WHERE connection_id = $1`, [s.connectionId]);
        await new Promise((r2) => setTimeout(r2, 20));
        await w.started(s, { idToken: null, evseId: 2 });
        expect((await reservationRow(r.id)).lifecycle).toBe('Active');

        await w.authorize(s, d.idTags[0]!);
        expect((await w.internal('POST', `/internal/stations/${s.stationId}/connectivity`, { event: 'disconnected', connectionId: s.connectionId, at: new Date().toISOString() })).status).toBe(200);
        await w.started(s, { idToken: null, evseId: 2 });
        expect((await reservationRow(r.id)).lifecycle).toBe('Active');
      });

      it('never second-guesses a token that was named: an unknown token does not fall back to an authorization', async () => {
        const s = await w.station({ protocol: '2.0.1' });
        const d = await w.driver();
        const r = await w.reserve(s.stationId, d.id);
        await w.confirm(r.id);
        await w.authorize(s, d.idTags[0]!);
        const start = await w.started(s, { idToken: 'NOT-ENROLLED-TAG' });
        expect(start.authorizationStatus).toBe('Invalid');
        expect((await reservationRow(r.id)).lifecycle).toBe('Active');
        expect((await evidenceRow(s.connectionId))[0]!.consumed_at).toBeNull();
      });
    });

    it('a resend of the Started consumes nothing a second time', async () => {
      const s = await w.station({ protocol: '2.0.1' });
      const d = await w.driver();
      const r = await w.reserve(s.stationId, d.id);
      await w.confirm(r.id);
      const same = { idToken: d.idTags[0]!, reservationId: r.wireReservationId, transactionId: 'tx-resend', timestamp: new Date().toISOString() };
      await w.started(s, same);
      await w.started(s, same); // a resend carries the same content
      expect(await w.count('SELECT count(*) AS c FROM session.charging_session WHERE csms_reservation_id = $1', [r.id])).toBe(1);
    });
  });

  it('a reservation expiring and a session starting at the same time end in exactly one state', async () => {
    for (let i = 0; i < 6; i++) {
      const s = await w.station();
      const d = await w.driver();
      const r = await w.reserve(s.stationId, d.id);
      await w.confirm(r.id);
      await db.pool.query(`UPDATE operation.reservation SET expires_at = now() + interval '150 milliseconds' WHERE id = $1`, [r.id]);
      await new Promise((r2) => setTimeout(r2, 100 + i * 10));
      const [start] = await Promise.all([w.startTransaction(s, d.idTags[0]!, { reservationId: r.wireReservationId }), w.internal('POST', '/internal/commands/sweep')]);
      await new Promise((r2) => setTimeout(r2, 150));
      await w.internal('POST', '/internal/commands/sweep');
      const row = await reservationRow(r.id);
      const linked = await w.count('SELECT count(*) AS c FROM session.charging_session WHERE csms_reservation_id = $1', [r.id]);
      if (row.lifecycle === 'Consumed') expect({ linked, session: row.consumed_session_id !== null }).toEqual({ linked: 1, session: true });
      else expect({ lifecycle: row.lifecycle, linked, session: row.consumed_session_id }).toEqual({ lifecycle: 'Expired', linked: 0, session: null });
      expect(start.authorizationStatus).toBe('Accepted'); // the session is never refused because of its reservation
    }
  });

  it('keeps every group token out of the logs', async () => {
    const tokens = (await db.pool.query<{ group_token: string }>('SELECT group_token FROM access.driver')).rows.map((r) => r.group_token);
    expect(tokens.length).toBeGreaterThan(10);
    for (const token of tokens) for (const line of logs) expect(line).not.toContain(token);
  });
});
