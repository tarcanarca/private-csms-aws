import { randomUUID } from 'node:crypto';
import type { ClaimedCommand, CommandOutcomeKind, InboundEventEnvelope, ReservationView } from '@csms/contracts';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { reservationWorld, type ReservationWorld } from '../support/reservations.js';
import { OPERATOR_TOKEN, startControl } from '../support/stack.js';

// Phase 5 task 8 (ADR 0009 D11, D12): cancelling a reservation and letting it expire, without overstating what the charger
// does. A real PostgreSQL; the gateway's part (claim, outcome) is played through the same internal endpoints it uses.
describe('cancelling and expiring reservations (ADR 0009 D11, D12)', () => {
  let db: TestDatabase;
  let control: Awaited<ReturnType<typeof startControl>>;
  let disabled: Awaited<ReturnType<typeof startControl>>;
  let w: ReservationWorld;

  beforeAll(async () => {
    db = await createTestDatabase();
    control = await startControl(db.pool, { reservations: { enabled: true } });
    disabled = await startControl(db.pool); // creating is off here, cancelling must still work
    w = reservationWorld(db, control.url);
  });
  afterAll(async () => {
    await control.app.close();
    await disabled.app.close();
    await db.drop();
  });

  type St = Awaited<ReturnType<ReservationWorld['station']>>;
  const cancelOk = async (id: string): Promise<ReservationView> => {
    const res = await w.operator('POST', `/api/v1/reservations/${id}/cancel`);
    expect(res.status).toBe(200);
    return (await res.json()) as ReservationView;
  };
  const claimRes = (commandId: string, s: St) =>
    w.internal('POST', `/internal/commands/${commandId}/claim`, {
      stationId: s.stationId, connectionId: s.connectionId, connectionEpoch: s.epoch, gatewayInstanceId: 'gw-1', ocppMessageId: randomUUID(),
    });
  async function claim(commandId: string, s: St): Promise<ClaimedCommand> {
    const res = await claimRes(commandId, s);
    expect(res.status).toBe(200);
    return (await res.json()) as ClaimedCommand;
  }
  /** The gateway's report of how one CALL ended. */
  async function outcome(c: ClaimedCommand, kind: CommandOutcomeKind, s: St, detail?: string) {
    const env: InboundEventEnvelope = {
      schemaVersion: 1, idempotencyKey: `${c.commandId}:${c.attemptId}`, stationId: s.stationId, ocppVersion: '1.6', connectionId: s.connectionId,
      ocppMessageId: randomUUID(), receivedAt: '2027-01-01T00:00:00.000Z', eventType: 'CommandOutcome',
      payload: { commandId: c.commandId, attemptId: c.attemptId, outcome: kind, ...(detail && { detail }), observedAt: '2027-01-01T00:00:00.000Z' },
    };
    const res = await w.internal('POST', '/internal/ocpp/events', env);
    expect(res.status).toBe(200);
  }
  /** Reserved, sent and accepted by the charger. */
  async function confirmed(s: St, driverId: string): Promise<ReservationView & { commandId: string }> {
    const r = await w.reserve(s.stationId, driverId);
    const { id: commandId } = await w.reserveNowCommand(r.id);
    await outcome(await claim(commandId, s), 'Accepted', s);
    expect(await w.reservation(r.id)).toMatchObject({ lifecycle: 'Active', enforcement: 'Confirmed' });
    return { ...r, commandId };
  }
  const dbRow = async (id: string) =>
    (await db.pool.query<{ lifecycle: string; enforcement: string; last_charger_status: string | null }>(
      'SELECT lifecycle, enforcement, last_charger_status FROM operation.reservation WHERE id = $1', [id],
    )).rows[0]!;

  describe('cancelling', () => {
    it('a reservation that never reached the charger is cancelled at once, its ReserveNow is abandoned and the slot is free', async () => {
      const s = await w.station({ slots: 1 });
      const d = await w.driver();
      const r = await w.reserve(s.stationId, d.id);
      expect(await w.capacity(s.stationId)).toMatchObject({ reserved: 1, remaining: 0 });

      const view = await cancelOk(r.id);
      expect(view).toMatchObject({ lifecycle: 'Cancelled', enforcement: 'Cancelled' });
      const reserveNow = await w.reserveNowCommand(r.id);
      expect(reserveNow.state).toBe('Failed');
      expect(await w.cancelCommand(r.id)).toEqual([]); // nothing was sent, so nothing needs cancelling
      expect((await claimRes(reserveNow.id, s)).status).toBe(409); // and the abandoned ReserveNow can never go out
      expect(await w.count('SELECT count(*) AS c FROM operation.command_attempt WHERE command_id = $1', [reserveNow.id])).toBe(0);
      expect(await w.capacity(s.stationId)).toMatchObject({ reserved: 0, remaining: 1 });
      expect((await w.reserveRaw(s.stationId, d.id)).status).toBe(201); // the driver may reserve again
    });

    it('a reservation the charger holds is CancelPending, keeps its slot, and exactly one CancelReservation is sent', async () => {
      const s = await w.station({ slots: 1 });
      const d = await w.driver();
      const r = await confirmed(s, d.id);
      const view = await cancelOk(r.id);
      expect(view).toMatchObject({ lifecycle: 'Cancelled', enforcement: 'CancelPending' });
      const commands = await w.cancelCommand(r.id);
      expect(commands).toHaveLength(1);
      expect(commands[0]!.state).toBe('Queued');
      expect(await w.count(`SELECT count(*) AS c FROM messaging.outbox_event WHERE event_type = 'CommandRequested' AND aggregate_id = $1`, [commands[0]!.id])).toBe(1);
      // Not released until the charger says so: the slot and the driver's limit stay used.
      expect(await w.capacity(s.stationId)).toMatchObject({ reserved: 1, remaining: 0 });
      const again = await w.reserveRaw(s.stationId, d.id);
      expect(again.status).toBe(409);
      expect(((await again.json()) as { error: { code: string } }).error.code).toBe('driver_has_reservation');

      // Cancelling again is the same answer and adds nothing.
      expect(await cancelOk(r.id)).toEqual(view);
      expect(await w.cancelCommand(r.id)).toHaveLength(1);

      // The charger accepts: released.
      await outcome(await claim(commands[0]!.id, s), 'Accepted', s);
      expect(await w.reservation(r.id)).toMatchObject({ lifecycle: 'Cancelled', enforcement: 'Cancelled', lastChargerStatus: 'Accepted' });
      expect(await w.capacity(s.stationId)).toMatchObject({ reserved: 0, remaining: 1 });
      expect((await w.reserveRaw(s.stationId, d.id)).status).toBe(201);
    });

    it('a CancelReservation the charger refuses keeps the slot held until the original expiry; an ambiguous one does too', async () => {
      const s = await w.station({ slots: 2 });
      const [a, b] = [await w.driver(), await w.driver()];
      const refused = await confirmed(s, a.id);
      const silent = await confirmed(s, b.id);
      await cancelOk(refused.id);
      await cancelOk(silent.id);
      const [cr, cs] = [(await w.cancelCommand(refused.id))[0]!, (await w.cancelCommand(silent.id))[0]!];
      await outcome(await claim(cr.id, s), 'Rejected', s);
      await outcome(await claim(cs.id, s), 'Timeout', s);
      expect(await w.reservation(refused.id)).toMatchObject({ lifecycle: 'Cancelled', enforcement: 'Confirmed' }); // treated as still held
      expect(await w.reservation(silent.id)).toMatchObject({ lifecycle: 'Cancelled', enforcement: 'Unknown' });
      expect(await w.capacity(s.stationId)).toMatchObject({ reserved: 2, remaining: 0 });
      // The original expiry is the physical release.
      await db.pool.query(`UPDATE operation.reservation SET expires_at = now() - interval '1 second' WHERE id = ANY($1)`, [[refused.id, silent.id]]);
      expect(await w.capacity(s.stationId)).toMatchObject({ reserved: 0, remaining: 2 });
    });

    it('a late ReserveNow answer after the cancellation does not undo it', async () => {
      const s = await w.station({ slots: 1 });
      const d = await w.driver();
      const r = await w.reserve(s.stationId, d.id);
      const reserveNow = await claim((await w.reserveNowCommand(r.id)).id, s); // sent, answer still on its way
      await cancelOk(r.id);
      expect(await dbRow(r.id)).toMatchObject({ lifecycle: 'Cancelled', enforcement: 'CancelPending' });
      await outcome(reserveNow, 'Accepted', s); // the charger did take it, so the cancel is still needed
      expect(await dbRow(r.id)).toMatchObject({ lifecycle: 'Cancelled', enforcement: 'CancelPending' });
      expect(await w.cancelCommand(r.id)).toHaveLength(1);
    });

    it('a ReserveNow that the charger refuses after the cancellation leaves nothing to cancel', async () => {
      const s = await w.station({ slots: 1 });
      const r = await w.reserve(s.stationId, (await w.driver()).id);
      const reserveNow = await claim((await w.reserveNowCommand(r.id)).id, s);
      await cancelOk(r.id);
      await outcome(reserveNow, 'Rejected', s, 'Occupied');
      expect(await dbRow(r.id)).toMatchObject({ lifecycle: 'Cancelled', enforcement: 'Cancelled' });
    });

    it('cannot cancel a reservation a session used or one that has expired, and answers 404, 400 and 401 as usual', async () => {
      const s = await w.station();
      const d = await w.driver();
      const used = await w.reserve(s.stationId, d.id);
      await w.startTransaction(s, d.idTags[0]!, { reservationId: used.wireReservationId });
      for (const [id, label] of [[used.id, 'consumed']] as const) {
        const res = await w.operator('POST', `/api/v1/reservations/${id}/cancel`);
        expect({ label, status: res.status, code: ((await res.json()) as { error: { code: string } }).error.code }).toEqual({ label, status: 409, code: 'reservation_not_cancellable' });
      }
      const old = await w.reserve(s.stationId, (await w.driver()).id);
      await db.pool.query(`UPDATE operation.reservation SET expires_at = now() - interval '1 second' WHERE id = $1`, [old.id]);
      expect((await w.operator('POST', `/api/v1/reservations/${old.id}/cancel`)).status).toBe(409);
      await w.internal('POST', '/internal/commands/sweep');
      expect((await w.operator('POST', `/api/v1/reservations/${old.id}/cancel`)).status).toBe(409); // now Expired
      expect((await w.operator('POST', `/api/v1/reservations/${randomUUID()}/cancel`)).status).toBe(404);
      expect((await w.operator('POST', '/api/v1/reservations/not-a-uuid/cancel')).status).toBe(400);
      expect((await w.internal('POST', `/api/v1/reservations/${old.id}/cancel`)).status).toBe(401);
    });

    it('works while creating reservations is switched off', async () => {
      const s = await w.station();
      const r = await w.reserve(s.stationId, (await w.driver()).id);
      const res = await fetch(`${disabled.url}/api/v1/reservations/${r.id}/cancel`, {
        method: 'POST', headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
      });
      expect(res.status).toBe(200);
      expect(await dbRow(r.id)).toMatchObject({ lifecycle: 'Cancelled' });
    });

    /** Resolves 'blocked' when `p` has not finished after `ms`. */
    const settledWithin = (p: Promise<unknown>, ms = 400) => Promise.race([p.then(() => 'done' as const), new Promise<'blocked'>((r) => setTimeout(() => r('blocked'), ms))]);
    /**
     * Holds the station row lock on a connection of its own (not from the shared test pool, whose 5 connections the waiting
     * request and the checks below need), runs `during`, then commits.
     */
    async function holdingStationLock<T>(stationId: string, mode: 'FOR SHARE' | 'FOR UPDATE', during: (client: pg.Client) => Promise<T>): Promise<T> {
      const client = new pg.Client({ connectionString: db.url });
      await client.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT 1 FROM station.station WHERE station_id = $1 ${mode}`, [stationId]);
        return await during(client);
      } finally {
        await client.query('COMMIT');
        await client.end();
      }
    }

    it('a cancel waits for a claim that holds the station lock, so it sees the ReserveNow as sent (deterministic)', async () => {
      const s = await w.station({ slots: 1 });
      const r = await w.reserve(s.stationId, (await w.driver()).id);
      const pending = await holdingStationLock(s.stationId, 'FOR SHARE', async () => {
        const res = w.operator('POST', `/api/v1/reservations/${r.id}/cancel`);
        expect(await settledWithin(res)).toBe('blocked');
        // Wrapped, so holdingStationLock commits (and releases the lock) before anyone waits for the request.
        return { res };
      });
      const done = await pending.res;
      expect(done.status).toBe(200);
      // The cancel ran after the lock was released: it saw the ReserveNow as never claimed, cancelled at once.
      expect(await done.json()).toMatchObject({ lifecycle: 'Cancelled', enforcement: 'Cancelled' });
    });

    it('a claim waits for a cancel that holds the station lock, so it sees the reservation cancelled (deterministic)', async () => {
      const s = await w.station({ slots: 1 });
      const r = await w.reserve(s.stationId, (await w.driver()).id);
      const command = await w.reserveNowCommand(r.id);
      // The lock holder plays the cancellation: it changes the reservation inside the transaction that holds the lock.
      const res = await holdingStationLock(s.stationId, 'FOR UPDATE', async (client) => {
        await client.query(`UPDATE operation.reservation SET lifecycle = 'Cancelled', enforcement = 'Cancelled', row_version = row_version + 1 WHERE id = $1`, [r.id]);
        const claiming = claimRes(command.id, s);
        expect(await settledWithin(claiming)).toBe('blocked');
        return { claiming };
      });
      expect((await res.claiming).status).toBe(409); // not claimable: the ReserveNow is never sent for a cancelled reservation
      expect(await w.count('SELECT count(*) AS c FROM operation.command_attempt WHERE command_id = $1', [command.id])).toBe(0);
    });

    it('a cancel and the claim of its ReserveNow at the same time end consistently: sent and cancelling, or cancelled and never sent (probabilistic smoke)', async () => {
      const results = { sentThenCancelled: 0, cancelledFirst: 0 };
      for (let i = 0; i < 12; i++) {
        const s = await w.station({ slots: 1 });
        const r = await w.reserve(s.stationId, (await w.driver()).id);
        const command = await w.reserveNowCommand(r.id);
        const [claimed] = await Promise.all([claimRes(command.id, s), w.operator('POST', `/api/v1/reservations/${r.id}/cancel`)]);
        const attempts = await w.count('SELECT count(*) AS c FROM operation.command_attempt WHERE command_id = $1', [command.id]);
        const row = await dbRow(r.id);
        const cancels = await w.cancelCommand(r.id);
        if (claimed.status === 200) {
          // The ReserveNow went out first, so the charger may hold it: the cancellation must reach it.
          expect({ attempts, lifecycle: row.lifecycle, enforcement: row.enforcement, cancels: cancels.length }).toEqual({ attempts: 1, lifecycle: 'Cancelled', enforcement: 'CancelPending', cancels: 1 });
          results.sentThenCancelled++;
        } else {
          // The cancellation won, so the ReserveNow must never be sent and nothing is left to cancel.
          expect({ attempts, lifecycle: row.lifecycle, enforcement: row.enforcement, cancels: cancels.length }).toEqual({ attempts: 0, lifecycle: 'Cancelled', enforcement: 'Cancelled', cancels: 0 });
          results.cancelledFirst++;
        }
      }
      expect(results.sentThenCancelled + results.cancelledFirst).toBe(12);
    });
  });

  describe('expiry (the sweep the Coordinator runs)', () => {
    const sweep = async () => (await (await w.internal('POST', '/internal/commands/sweep')).json()) as { reservationsExpired?: number; expired: number };
    // A reservation and its commands share one expiry, so both move.
    const expireNow = async (...ids: string[]) => {
      await db.pool.query(`UPDATE operation.reservation SET expires_at = now() - interval '1 second' WHERE id = ANY($1)`, [ids]);
      await db.pool.query(`UPDATE operation.remote_command SET expires_at = now() - interval '1 second' WHERE reservation_id = ANY($1)`, [ids]);
    };

    it('closes reservations past their expiry, once, and leaves the others alone', async () => {
      const s = await w.station({ slots: 3 });
      const [a, b, c] = [await w.driver(), await w.driver(), await w.driver()];
      const held = await confirmed(s, a.id);
      const pending = await w.reserve(s.stationId, b.id);
      const later = await w.reserve(s.stationId, c.id);
      await expireNow(held.id, pending.id);
      const first = await sweep();
      expect(first.reservationsExpired).toBe(2);
      expect(await dbRow(held.id)).toMatchObject({ lifecycle: 'Expired', enforcement: 'Cancelled' });
      expect(await dbRow(pending.id)).toMatchObject({ lifecycle: 'Expired', enforcement: 'Cancelled' });
      expect(await dbRow(later.id)).toMatchObject({ lifecycle: 'Active', enforcement: 'Pending' });
      expect((await sweep()).reservationsExpired).toBe(0);
      // The unsent ReserveNow of an expired reservation expires with it and is never offered again.
      expect((await w.reserveNowCommand(pending.id)).state).toBe('Expired');
    });

    it('closes the charger status of a cancelled reservation at the original expiry, and a rejected one keeps its word', async () => {
      const s = await w.station({ slots: 2 });
      const [a, b] = [await w.driver(), await w.driver()];
      const cancelling = await confirmed(s, a.id);
      await cancelOk(cancelling.id);
      const rejected = await w.reserve(s.stationId, b.id);
      await w.setEnforcement(rejected.id, 'Rejected');
      await expireNow(cancelling.id, rejected.id);
      await sweep();
      expect(await dbRow(cancelling.id)).toMatchObject({ lifecycle: 'Cancelled', enforcement: 'Cancelled' });
      expect(await dbRow(rejected.id)).toMatchObject({ lifecycle: 'Expired', enforcement: 'Rejected' });
    });

    it('two sweeps at once move each reservation exactly once', async () => {
      const s = await w.station({ slots: 4 });
      const ids: string[] = [];
      for (let i = 0; i < 4; i++) ids.push((await w.reserve(s.stationId, (await w.driver()).id)).id);
      await expireNow(...ids);
      const [x, y] = await Promise.all([sweep(), sweep()]);
      expect((x.reservationsExpired ?? 0) + (y.reservationsExpired ?? 0)).toBe(4);
      expect(await w.count(`SELECT count(*) AS c FROM operation.reservation WHERE id = ANY($1) AND lifecycle = 'Expired'`, [ids])).toBe(4);
    });

    it('frees the slot before the sweep runs, because capacity ignores a reservation past its expiry', async () => {
      const s = await w.station({ slots: 1 });
      const r = await w.reserve(s.stationId, (await w.driver()).id);
      expect((await w.reserveRaw(s.stationId, (await w.driver()).id)).status).toBe(409);
      await expireNow(r.id);
      expect(await w.capacity(s.stationId)).toMatchObject({ reserved: 0, remaining: 1 });
      expect((await w.reserveRaw(s.stationId, (await w.driver()).id)).status).toBe(201);
    });
  });
});
