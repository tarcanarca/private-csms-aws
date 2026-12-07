import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CommandType } from '@csms/contracts';
import type { NewCommand, StoredCommand } from '@csms/domain-commands';
import { applyConnectivity, commandTx, insertStation, PgCommandRepository, withTransaction } from '@csms/persistence';
import { createTestDatabase, type TestDatabase } from '../support/db.js';

const HASH = 'a'.repeat(64);
const OTHER_HASH = 'b'.repeat(64);
const RAW_TAG = 'RAWTAG-SECRET-1';
const T0 = Date.parse('2030-01-01T00:00:00.000Z');
const at = (offsetMs: number): string => new Date(T0 + offsetMs).toISOString();

describe('PgCommandRepository (ADR 0008)', () => {
  let db: TestDatabase;
  let repo: PgCommandRepository;
  let n = 0;
  const next = (p: string) => `${p}-${++n}`;

  beforeAll(async () => {
    db = await createTestDatabase();
    repo = new PgCommandRepository(db.pool);
  });
  afterAll(async () => db.drop());

  /** Station that is connected on a fresh connection; returns the epoch it holds. */
  async function connectedStation(): Promise<{ stationId: string; connectionId: string; epoch: number }> {
    const stationId = next('CP');
    await insertStation(db.pool, stationId, 'Accepted', 'hash');
    const connectionId = randomUUID();
    const r = await applyConnectivity(db.pool, stationId, { event: 'connected', connectionId, at: at(0) });
    return { stationId, connectionId, epoch: r!.connectionEpoch! };
  }

  async function addSession(stationId: string, connectorId = 1): Promise<string> {
    await db.pool.query('INSERT INTO station.connector (station_id, connector_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [
      stationId,
      connectorId,
    ]);
    const { rows } = await db.pool.query<{ id: string }>(
      `INSERT INTO session.charging_session
         (station_id, connector_id, id_tag_hash, id_tag_hint, authorization_status, started_at, meter_start_wh,
          start_connection_id, start_ocpp_message_id, received_at)
       VALUES ($1, $2, $3, 'hint', 'Accepted', now(), 0, $4, $5, now()) RETURNING id`,
      [stationId, connectorId, HASH, randomUUID(), randomUUID()],
    );
    return rows[0]!.id;
  }

  const newStart = (stationId: string, over: Partial<NewCommand> = {}): NewCommand => ({
    requestIdempotencyKey: next('key'),
    stationId,
    commandType: 'RemoteStart' as CommandType,
    connectorId: 1,
    evseId: null,
    sessionId: null,
    remoteStartId: null,
    idTagHash: HASH,
    idTagHint: '****1A2B',
    dispatchPayload: { idTag: RAW_TAG },
    expiresAt: at(120_000),
    ...over,
  });

  const insert = (c: NewCommand, now = at(0)) => repo.withTransaction((tx) => tx.insertCommand(c, now));
  const get = async (id: string): Promise<StoredCommand> => (await repo.withTransaction((tx) => tx.findById(id)))!;
  const payloadOf = async (id: string) =>
    (await db.pool.query<{ p: unknown }>('SELECT dispatch_payload AS p FROM operation.remote_command WHERE id = $1', [id])).rows[0]!.p;

  async function claimOk(command: StoredCommand, s: { connectionId: string; epoch: number }, now = at(1_000)) {
    const r = await repo.withTransaction((tx) =>
      tx.claim(command.id, { connectionId: s.connectionId, connectionEpoch: s.epoch, gatewayInstanceId: 'gw-1', ocppMessageId: randomUUID() }, now),
    );
    if (r.kind !== 'claimed') throw new Error(`expected claimed, got ${r.kind}`);
    return r;
  }

  describe('insert', () => {
    it('is idempotent on the key and appends exactly one CommandRequested outbox row without any idTag', async () => {
      const s = await connectedStation();
      const c = newStart(s.stationId);
      const first = await insert(c);
      const second = await insert({ ...c, dispatchPayload: { idTag: 'DIFFERENT' } });
      expect(first.created).toBe(true);
      expect(second.created).toBe(false);
      expect(second.command.id).toBe(first.command.id);
      expect(first.command).toMatchObject({ state: 'Queued', rowVersion: 1, dispatchedAt: null });
      const { rows } = await db.pool.query<{ event_type: string; payload: Record<string, unknown>; aggregate_id: string }>(
        'SELECT event_type, payload, aggregate_id FROM messaging.outbox_event WHERE aggregate_id = $1',
        [first.command.id],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.event_type).toBe('CommandRequested');
      expect(Object.keys(rows[0]!.payload).sort()).toEqual(['commandId', 'commandType', 'createdAt', 'stationId']);
      expect(JSON.stringify(rows[0]!.payload)).not.toContain(RAW_TAG);
      expect(JSON.stringify(rows[0]!.payload).toLowerCase()).not.toContain('idtag');
      expect(await payloadOf(first.command.id)).toEqual({ idTag: RAW_TAG });
    });

    it('assigns a remoteStartId from the sequence to RemoteStart rows only', async () => {
      const s = await connectedStation();
      const a = await insert(newStart(s.stationId));
      const b = await insert(newStart(s.stationId));
      expect(a.command.remoteStartId).toBeGreaterThan(0);
      expect(b.command.remoteStartId).toBeGreaterThan(a.command.remoteStartId!);
      const sessionId = await addSession(s.stationId);
      const stop = await insert(
        newStart(s.stationId, { commandType: 'RemoteStop', idTagHash: null, sessionId, connectorId: null, dispatchPayload: {} }),
      );
      expect(stop.command.remoteStartId).toBeNull();
    });

    it('allows a concurrent duplicate key: one created, one existing, one outbox row', async () => {
      const s = await connectedStation();
      const c = newStart(s.stationId);
      const [x, y] = await Promise.all([insert(c), insert(c)]);
      expect([x.created, y.created].sort()).toEqual([false, true]);
      expect(x.command.id).toBe(y.command.id);
      const { rows } = await db.pool.query('SELECT 1 FROM messaging.outbox_event WHERE aggregate_id = $1', [x.command.id]);
      expect(rows).toHaveLength(1);
    });
  });

  describe('claim and fencing', () => {
    it('claims a queued command: Dispatched, attempt row, payload returned', async () => {
      const s = await connectedStation();
      const { command } = await insert(newStart(s.stationId));
      const r = await claimOk(command, s);
      expect(r.command).toMatchObject({ state: 'Dispatched', dispatchedAt: at(1_000), rowVersion: 2 });
      expect(r.dispatchPayload).toEqual({ idTag: RAW_TAG }); // the claim response carries the tag once
      expect(await payloadOf(command.id)).toEqual({}); // review finding 1: scrubbed in the claim transaction
      expect(JSON.stringify((await db.pool.query('SELECT * FROM operation.remote_command WHERE id = $1', [command.id])).rows)).not.toContain(RAW_TAG);
      const attempts = await repo.withTransaction((tx) => tx.attemptsOf(command.id));
      expect(attempts).toHaveLength(1);
      expect(attempts[0]).toMatchObject({ id: r.attemptId, connectionEpoch: s.epoch, connectionId: s.connectionId, sentAt: null, outcome: null });
    });

    it('fences a stale epoch and a wrong connection id, and leaves the command Queued', async () => {
      const s = await connectedStation();
      const { command } = await insert(newStart(s.stationId));
      const claim = (connectionId: string, connectionEpoch: number) =>
        repo.withTransaction((tx) => tx.claim(command.id, { connectionId, connectionEpoch, gatewayInstanceId: 'gw', ocppMessageId: 'm' }, at(1_000)));
      expect((await claim(s.connectionId, s.epoch - 1)).kind).toBe('fenced');
      expect((await claim(s.connectionId, s.epoch + 1)).kind).toBe('fenced');
      expect((await claim(randomUUID(), s.epoch)).kind).toBe('fenced');
      // The station reconnects: the old epoch and connection are no longer accepted.
      const conn2 = randomUUID();
      const bump = await applyConnectivity(db.pool, s.stationId, { event: 'connected', connectionId: conn2, at: at(500) });
      expect(bump).toEqual({ recorded: true, connectionEpoch: s.epoch + 1 });
      expect((await claim(s.connectionId, s.epoch)).kind).toBe('fenced');
      expect((await claim(s.connectionId, s.epoch + 1)).kind).toBe('fenced');
      expect((await get(command.id)).state).toBe('Queued');
      expect(await repo.withTransaction((tx) => tx.attemptsOf(command.id))).toHaveLength(0);
      expect((await claim(conn2, s.epoch + 1)).kind).toBe('claimed');
    });

    it('returns not_claimable for an expired, an already dispatched and an unknown command', async () => {
      const s = await connectedStation();
      const expired = (await insert(newStart(s.stationId, { expiresAt: at(500) }))).command;
      const input = { connectionId: s.connectionId, connectionEpoch: s.epoch, gatewayInstanceId: 'gw', ocppMessageId: 'm' };
      expect((await repo.withTransaction((tx) => tx.claim(expired.id, input, at(1_000)))).kind).toBe('not_claimable');
      const once = (await insert(newStart(s.stationId))).command;
      await claimOk(once, s);
      expect((await repo.withTransaction((tx) => tx.claim(once.id, input, at(2_000)))).kind).toBe('not_claimable');
      expect((await repo.withTransaction((tx) => tx.claim(randomUUID(), input, at(2_000)))).kind).toBe('not_claimable');
      expect(await repo.withTransaction((tx) => tx.attemptsOf(once.id))).toHaveLength(1);
    });

    it('a stale connected report does not bump the epoch and is superseded', async () => {
      const s = await connectedStation();
      const stale = await applyConnectivity(db.pool, s.stationId, { event: 'connected', connectionId: randomUUID(), at: at(-1_000) });
      expect(stale).toEqual({ recorded: true, superseded: true });
      expect(await applyConnectivity(db.pool, s.stationId, { event: 'heartbeat', connectionId: s.connectionId, at: at(10) })).toEqual({ recorded: true });
      expect(await applyConnectivity(db.pool, 'NOPE', { event: 'connected', connectionId: randomUUID(), at: at(0) })).toBeNull();
      const claimable = (await insert(newStart(s.stationId))).command;
      expect((await claimOk(claimable, s)).command.state).toBe('Dispatched');
    });

    it('an epoch bump waits for an in-flight claim, and a claim waits for an in-flight bump', async () => {
      // Claim holds FOR SHARE: the bump must not finish before the claim transaction commits.
      const s = await connectedStation();
      const { command } = await insert(newStart(s.stationId));
      const input = { connectionId: s.connectionId, connectionEpoch: s.epoch, gatewayInstanceId: 'gw', ocppMessageId: 'm' };
      const order: string[] = [];
      let bump!: Promise<unknown>;
      await withTransaction(db.pool, async (q) => {
        const r = await commandTx(q).claim(command.id, input, at(1_000));
        expect(r.kind).toBe('claimed');
        bump = applyConnectivity(db.pool, s.stationId, { event: 'connected', connectionId: randomUUID(), at: at(500) }).then(() => order.push('bump'));
        await new Promise((res) => setTimeout(res, 300));
        order.push('commit');
      });
      await bump;
      expect(order).toEqual(['commit', 'bump']);

      // Bump holds the row: a claim with the old epoch must wait, then be fenced.
      const s2 = await connectedStation();
      const c2 = (await insert(newStart(s2.stationId))).command;
      const order2: string[] = [];
      let claim!: Promise<string>;
      await withTransaction(db.pool, async (q) => {
        await applyConnectivity(q, s2.stationId, { event: 'connected', connectionId: randomUUID(), at: at(500) });
        claim = repo
          .withTransaction((tx) =>
            tx.claim(c2.id, { connectionId: s2.connectionId, connectionEpoch: s2.epoch, gatewayInstanceId: 'gw', ocppMessageId: 'm' }, at(1_000)),
          )
          .then((r) => {
            order2.push('claim');
            return r.kind;
          });
        await new Promise((res) => setTimeout(res, 300));
        order2.push('commit');
      });
      expect(await claim).toBe('fenced');
      expect(order2).toEqual(['commit', 'claim']);
    });

    it('concurrent bump and claim: a claim succeeds only against the epoch current at its lock time', async () => {
      let claimedFirst = 0;
      let fencedFirst = 0;
      for (let i = 0; i < 40; i++) {
        const s = await connectedStation();
        const { command } = await insert(newStart(s.stationId));
        const conn2 = randomUUID();
        const [bump, claim] = await Promise.all([
          applyConnectivity(db.pool, s.stationId, { event: 'connected', connectionId: conn2, at: at(500) }),
          repo.withTransaction((tx) =>
            tx.claim(command.id, { connectionId: s.connectionId, connectionEpoch: s.epoch, gatewayInstanceId: 'gw', ocppMessageId: 'm' }, at(1_000)),
          ),
        ]);
        expect(bump).toEqual({ recorded: true, connectionEpoch: s.epoch + 1 });
        const row = (await db.pool.query<{ connection_epoch: string; connected_connection_id: string }>(
          'SELECT connection_epoch, connected_connection_id FROM station.station WHERE station_id = $1',
          [s.stationId],
        )).rows[0]!;
        expect(Number(row.connection_epoch)).toBe(s.epoch + 1);
        expect(row.connected_connection_id).toBe(conn2);
        const attempts = await repo.withTransaction((tx) => tx.attemptsOf(command.id));
        if (claim.kind === 'claimed') {
          // Serialized before the bump: it saw the old epoch, which was current at that time.
          claimedFirst++;
          expect(attempts).toHaveLength(1);
          expect(attempts[0]!.connectionEpoch).toBe(s.epoch);
          expect((await get(command.id)).state).toBe('Dispatched');
        } else {
          // Serialized after the bump: the old epoch must be refused.
          fencedFirst++;
          expect(claim.kind).toBe('fenced');
          expect(attempts).toHaveLength(0);
          expect((await get(command.id)).state).toBe('Queued');
        }
        // After the bump has committed, the old epoch is never accepted again.
        const second = (await insert(newStart(s.stationId))).command;
        const late = await repo.withTransaction((tx) =>
          tx.claim(second.id, { connectionId: s.connectionId, connectionEpoch: s.epoch, gatewayInstanceId: 'gw', ocppMessageId: 'm2' }, at(2_000)),
        );
        expect(late.kind).toBe('fenced');
      }
      // Both interleavings are legal; this only documents which ones the run produced.
      expect(claimedFirst + fencedFirst).toBe(40);
    });
  });

  describe('markSent and outcomes', () => {
    it('rejects a second markSent for the same attempt and for another attempt of the command', async () => {
      const s = await connectedStation();
      const { command } = await insert(newStart(s.stationId));
      const a = await claimOk(command, s);
      expect(await repo.withTransaction((tx) => tx.markSent(a.attemptId, at(1_100)))).toBe(true);
      expect(await repo.withTransaction((tx) => tx.markSent(a.attemptId, at(1_200)))).toBe(false);
      // A second attempt row (as a defect or a manual repair would create) cannot be sent: partial unique index.
      const { rows } = await db.pool.query<{ id: string }>(
        `INSERT INTO operation.command_attempt (command_id, connection_id, connection_epoch, gateway_instance_id, ocpp_message_id)
         VALUES ($1, $2, $3, 'gw-2', 'm2') RETURNING id`,
        [command.id, s.connectionId, s.epoch],
      );
      expect(await repo.withTransaction((tx) => tx.markSent(rows[0]!.id, at(1_300)))).toBe(false);
      const attempts = await repo.withTransaction((tx) => tx.attemptsOf(command.id));
      expect(attempts.filter((x) => x.sentAt !== null)).toHaveLength(1);
    });

    it('applies outcomes per the state table, once per attempt, and records evidence only after Completed', async () => {
      let s = await connectedStation();
      const outcome = (commandId: string, attemptId: string, o: 'Accepted' | 'Rejected' | 'CallError' | 'Timeout') =>
        repo.withTransaction((tx) => tx.applyOutcome({ commandId, attemptId, outcome: o, responsePayload: { status: o }, respondedAt: at(2_000) }));
      const cases: Array<['Accepted' | 'Rejected' | 'CallError' | 'Timeout', string]> = [
        ['Accepted', 'Acknowledged'],
        ['Rejected', 'Rejected'],
        ['CallError', 'Failed'],
        ['Timeout', 'Indeterminate'],
      ];
      for (const [o, expected] of cases) {
        const { command } = await insert(newStart(s.stationId));
        const a = await claimOk(command, s);
        const r = await outcome(command.id, a.attemptId, o);
        expect(r).toMatchObject({ previousState: 'Dispatched', stateChanged: true, attemptUpdated: true });
        expect(r.command!.state).toBe(expected);
        const dup = await outcome(command.id, a.attemptId, o);
        expect(dup).toMatchObject({ stateChanged: false, attemptUpdated: false });
        expect(dup.command!.state).toBe(expected);
        const attempt = (await repo.withTransaction((tx) => tx.attemptsOf(command.id)))[0]!;
        expect(attempt).toMatchObject({ outcome: o, responsePayload: { status: o }, respondedAt: at(2_000) });
      }
      expect(await outcome(randomUUID(), randomUUID(), 'Accepted')).toMatchObject({ command: null, attemptUpdated: false });

      // Reorder: observation completes first, the late Accepted is evidence only.
      s = await connectedStation();
      const { command } = await insert(newStart(s.stationId));
      const a = await claimOk(command, s);
      const sessionId = await addSession(s.stationId);
      await repo.withTransaction((tx) =>
        tx.matchStartObservation(
          { stationId: s.stationId, protocol: '1.6', sessionId, idTagHash: HASH, connectorId: 1, evseId: null, remoteStartId: null, observedAt: at(1_500) },
          120_000,
          at(1_500),
        ),
      );
      const late = await outcome(command.id, a.attemptId, 'Accepted');
      expect(late).toMatchObject({ previousState: 'Completed', stateChanged: false, attemptUpdated: true });
      expect((await get(command.id)).state).toBe('Completed');

      // Late evidence resolves Indeterminate.
      const ind = (await insert(newStart(s.stationId))).command;
      const ia = await claimOk(ind, s);
      await outcome(ind.id, ia.attemptId, 'Timeout');
      const second = await db.pool.query<{ id: string }>(
        `INSERT INTO operation.command_attempt (command_id, connection_id, connection_epoch, gateway_instance_id, ocpp_message_id)
         VALUES ($1, $2, $3, 'gw', 'late') RETURNING id`,
        [ind.id, s.connectionId, s.epoch],
      );
      const resolved = await outcome(ind.id, second.rows[0]!.id, 'Accepted');
      expect(resolved).toMatchObject({ previousState: 'Indeterminate', stateChanged: true });
      expect(resolved.command!.state).toBe('Acknowledged');
    });

    it('setState is optimistic on row_version', async () => {
      const s = await connectedStation();
      const { command } = await insert(newStart(s.stationId));
      expect(await repo.withTransaction((tx) => tx.setState(command.id, 'Failed', command.rowVersion + 5, at(10)))).toBe(false);
      expect(await repo.withTransaction((tx) => tx.setState(command.id, 'Failed', command.rowVersion, at(10)))).toBe(true);
      expect(await repo.withTransaction((tx) => tx.setState(command.id, 'Expired', command.rowVersion, at(10)))).toBe(false);
      const after = await get(command.id);
      expect(after).toMatchObject({ state: 'Failed', rowVersion: command.rowVersion + 1 });
      expect(await payloadOf(command.id)).toEqual({});
    });
  });

  describe('sweeps', () => {
    it('move states exactly as in ADR 0008, are idempotent, and scrub terminal payloads', async () => {
      // Sweeps are global, so this test runs in its own database.
      const own = await createTestDatabase();
      try {
        await sweepScenario(own);
      } finally {
        await own.drop();
      }
    });

    async function sweepScenario(own: TestDatabase) {
      const repo = new PgCommandRepository(own.pool);
      const insert = (c: NewCommand, now = at(0)) => repo.withTransaction((tx) => tx.insertCommand(c, now));
      const get = async (id: string) => (await repo.withTransaction((tx) => tx.findById(id)))!;
      const payloadOf = async (id: string) =>
        (await own.pool.query<{ p: unknown }>('SELECT dispatch_payload AS p FROM operation.remote_command WHERE id = $1', [id])).rows[0]!.p;
      const stationId = next('CP');
      await insertStation(own.pool, stationId, 'Accepted', 'hash');
      const connectionId = randomUUID();
      const s = {
        stationId,
        connectionId,
        epoch: (await applyConnectivity(own.pool, stationId, { event: 'connected', connectionId, at: at(0) }))!.connectionEpoch!,
      };
      const claimOk = async (command: StoredCommand, st: { connectionId: string; epoch: number }, now: string) => {
        const r = await repo.withTransaction((tx) =>
          tx.claim(command.id, { connectionId: st.connectionId, connectionEpoch: st.epoch, gatewayInstanceId: 'gw', ocppMessageId: randomUUID() }, now),
        );
        if (r.kind !== 'claimed') throw new Error(r.kind);
        return r;
      };
      const ctx = { now: at(200_000), staleDispatchThresholdMs: 60_000, matchWindowMs: 120_000 };

      const expiring = (await insert(newStart(s.stationId, { expiresAt: at(100_000) }))).command; // Queued, expired
      const fresh = (await insert(newStart(s.stationId, { expiresAt: at(900_000) }))).command; // Queued, still valid

      const stale = (await insert(newStart(s.stationId, { expiresAt: at(900_000) }))).command;
      await claimOk(stale, s, at(100_000)); // Dispatched 100 s ago > 60 s
      const recent = (await insert(newStart(s.stationId, { expiresAt: at(900_000) }))).command;
      await claimOk(recent, s, at(180_000)); // Dispatched 20 s ago

      const unmatched = (await insert(newStart(s.stationId, { expiresAt: at(900_000) }))).command;
      const ua = await claimOk(unmatched, s, at(50_000)); // window (120 s) elapsed at 170 s
      const lateInd = (await insert(newStart(s.stationId, { expiresAt: at(900_000) }))).command;
      const la = await claimOk(lateInd, s, at(50_000)); // Indeterminate, window (120 s) elapsed at 170 s
      const earlyInd = (await insert(newStart(s.stationId, { expiresAt: at(900_000) }))).command;
      const ea = await claimOk(earlyInd, s, at(150_000)); // Indeterminate, window open until 270 s
      for (const [c, a] of [[lateInd, la], [earlyInd, ea]] as const) {
        await repo.withTransaction((tx) =>
          tx.applyOutcome({ commandId: c.id, attemptId: a.attemptId, outcome: 'Timeout', responsePayload: null, respondedAt: at(160_000) }),
        );
      }
      const inWindow = (await insert(newStart(s.stationId, { expiresAt: at(900_000) }))).command;
      const wa = await claimOk(inWindow, s, at(150_000)); // window open until 270 s
      for (const [c, a] of [[unmatched, ua], [inWindow, wa]] as const) {
        await repo.withTransaction((tx) =>
          tx.applyOutcome({ commandId: c.id, attemptId: a.attemptId, outcome: 'Accepted', responsePayload: null, respondedAt: at(160_000) }),
        );
      }

      const run = () =>
        repo.withTransaction(async (tx) => ({
          expired: await tx.expireQueued(ctx),
          indeterminate: await tx.markStaleDispatched(ctx),
          failed: await tx.failUnmatchedAfterWindow(ctx),
        }));
      expect(await run()).toEqual({ expired: 1, indeterminate: 1, failed: 2 }); // unmatched Acknowledged + Indeterminate past window
      expect(await run()).toEqual({ expired: 0, indeterminate: 0, failed: 0 });

      const states = async (...cs: StoredCommand[]) => Promise.all(cs.map(async (c) => (await get(c.id)).state));
      expect(await states(expiring, fresh, stale, recent, unmatched, inWindow, lateInd, earlyInd)).toEqual([
        'Expired', 'Queued', 'Indeterminate', 'Dispatched', 'Failed', 'Acknowledged', 'Failed', 'Indeterminate',
      ]);
      expect(await payloadOf(expiring.id)).toEqual({});
      expect(await payloadOf(unmatched.id)).toEqual({});
      expect(await payloadOf(lateInd.id)).toEqual({});
      expect(await payloadOf(stale.id)).toEqual({}); // the tag left Control at the claim, so no ambiguous state keeps it
      expect(await payloadOf(earlyInd.id)).toEqual({});
      // Failed is terminal: late Accepted evidence only records on the attempt, and a later match does not complete it.
      const late = await repo.withTransaction((tx) =>
        tx.applyOutcome({ commandId: lateInd.id, attemptId: la.attemptId, outcome: 'Accepted', responsePayload: null, respondedAt: at(210_000) }),
      );
      expect(late.stateChanged).toBe(false);
      expect((await get(lateInd.id)).state).toBe('Failed');
      expect((await get(earlyInd.id)).rowVersion).toBe(3); // not touched by the sweeps
      expect(await payloadOf(fresh.id)).toEqual({ idTag: RAW_TAG }); // never claimed: still needed
      expect((await get(expiring.id)).rowVersion).toBe(2);
    }
  });

  describe('matching', () => {
    const obs = (stationId: string, sessionId: string, over: Record<string, unknown> = {}) => ({
      stationId,
      protocol: '1.6' as const,
      sessionId,
      idTagHash: HASH as string | null,
      connectorId: 1 as number | null,
      evseId: null as number | null,
      remoteStartId: null as number | null,
      observedAt: at(5_000),
      ...over,
    });
    const match = (o: ReturnType<typeof obs>, window = 120_000) =>
      repo.withTransaction((tx) => tx.matchStartObservation(o, window, o.observedAt));

    it('1.6: matches by idTagHash and connector, completes from Dispatched, sets matched_session_id, scrubs', async () => {
      const s = await connectedStation();
      const sessionId = await addSession(s.stationId, 1);
      const { command } = await insert(newStart(s.stationId, { connectorId: 1 }));
      await claimOk(command, s, at(1_000));
      expect(await match(obs(s.stationId, sessionId, { connectorId: 2 }))).toEqual([]); // wrong connector
      expect(await match(obs(s.stationId, sessionId, { idTagHash: OTHER_HASH }))).toEqual([]); // wrong tag
      expect(await match(obs(s.stationId, sessionId, { idTagHash: null }))).toEqual([]);
      expect(await match(obs('OTHER-STATION', sessionId))).toEqual([]);
      expect((await get(command.id)).state).toBe('Dispatched');
      expect(await match(obs(s.stationId, sessionId))).toEqual([command.id]);
      const done = await get(command.id);
      expect(done).toMatchObject({ state: 'Completed', matchedSessionId: sessionId, rowVersion: 3 });
      expect(await payloadOf(command.id)).toEqual({});
      expect(await match(obs(s.stationId, sessionId))).toEqual([]); // terminal: no second completion
    });

    it('1.6: a command without a connector matches any connector; Acknowledged and Indeterminate also complete', async () => {
      const s = await connectedStation();
      const sessionId = await addSession(s.stationId, 2);
      const ack = (await insert(newStart(s.stationId, { connectorId: null }))).command;
      const a = await claimOk(ack, s, at(1_000));
      await repo.withTransaction((tx) =>
        tx.applyOutcome({ commandId: ack.id, attemptId: a.attemptId, outcome: 'Accepted', responsePayload: null, respondedAt: at(1_100) }),
      );
      expect(await match(obs(s.stationId, sessionId, { connectorId: 2 }))).toEqual([ack.id]);

      const s2 = await connectedStation();
      const sid2 = await addSession(s2.stationId, 1);
      const ind = (await insert(newStart(s2.stationId))).command;
      const ia = await claimOk(ind, s2, at(1_000));
      await repo.withTransaction((tx) =>
        tx.applyOutcome({ commandId: ind.id, attemptId: ia.attemptId, outcome: 'Timeout', responsePayload: null, respondedAt: at(1_100) }),
      );
      expect(await match(obs(s2.stationId, sid2))).toEqual([ind.id]);
    });

    it('respects the window and ignores Queued commands', async () => {
      const s = await connectedStation();
      const sessionId = await addSession(s.stationId, 1);
      const queued = (await insert(newStart(s.stationId))).command;
      expect(await match(obs(s.stationId, sessionId))).toEqual([]);
      expect((await get(queued.id)).state).toBe('Queued');
      await claimOk(queued, s, at(10_000));
      expect(await match(obs(s.stationId, sessionId, { observedAt: at(9_999) }))).toEqual([]); // before dispatch
      expect(await match(obs(s.stationId, sessionId, { observedAt: at(130_001) }))).toEqual([]); // after window
      expect(await match(obs(s.stationId, sessionId, { observedAt: at(130_000) }))).toEqual([queued.id]); // edge inclusive
    });

    it('2.0.1: matches by remoteStartId, and falls back to idTagHash plus EVSE', async () => {
      const s = await connectedStation();
      const sessionId = await addSession(s.stationId, 1);
      const byId = (await insert(newStart(s.stationId, { evseId: 1, connectorId: null }))).command;
      const other = (await insert(newStart(s.stationId, { evseId: 1, connectorId: null, idTagHash: OTHER_HASH }))).command;
      await claimOk(byId, s, at(1_000));
      await claimOk(other, s, at(1_000));
      const o201 = (over: Record<string, unknown>) => obs(s.stationId, sessionId, { protocol: '2.0.1', connectorId: null, evseId: 1, ...over });
      expect(await match(o201({ remoteStartId: byId.remoteStartId! + 1000, idTagHash: HASH }))).toEqual([]); // id mismatch wins over tag
      // remoteStartId decides even if the tag differs.
      expect(await match(o201({ remoteStartId: other.remoteStartId, idTagHash: HASH }))).toEqual([other.id]);
      expect((await get(byId.id)).state).toBe('Dispatched');
      // Fallback: no remoteStartId on the observation.
      expect(await match(o201({ remoteStartId: null, evseId: 2 }))).toEqual([]);
      expect(await match(o201({ remoteStartId: null, evseId: 1 }))).toEqual([byId.id]);
    });

    it('RemoteStop completes when the target session ends, only for that session and station', async () => {
      const s = await connectedStation();
      const target = await addSession(s.stationId, 1);
      const unrelated = await addSession(s.stationId, 2);
      const stop = (
        await insert(newStart(s.stationId, { commandType: 'RemoteStop', idTagHash: null, connectorId: null, sessionId: target, dispatchPayload: {} }))
      ).command;
      await claimOk(stop, s, at(1_000));
      const end = (stationId: string, endedSessionId: string) =>
        repo.withTransaction((tx) => tx.matchStopObservation({ stationId, endedSessionId }, at(3_000)));
      expect(await end(s.stationId, unrelated)).toEqual([]);
      expect(await end('OTHER-STATION', target)).toEqual([]);
      expect(await end(s.stationId, target)).toEqual([stop.id]);
      expect((await get(stop.id)).state).toBe('Completed');
      expect(await end(s.stationId, target)).toEqual([]);
    });
  });

  describe('scrub', () => {
    it('scrubPayload only affects terminal commands', async () => {
      const s = await connectedStation();
      const { command } = await insert(newStart(s.stationId));
      expect(await repo.withTransaction((tx) => tx.scrubPayload(command.id))).toBe(false);
      expect(await payloadOf(command.id)).toEqual({ idTag: RAW_TAG });
      // Direct state change that bypasses the repository, as an old version of the code might leave it.
      await db.pool.query("UPDATE operation.remote_command SET state = 'Failed' WHERE id = $1", [command.id]);
      expect(await repo.withTransaction((tx) => tx.scrubPayload(command.id))).toBe(true);
      expect(await payloadOf(command.id)).toEqual({});
      expect(await repo.withTransaction((tx) => tx.scrubPayload(command.id))).toBe(false);
    });

    it('every path into a terminal state scrubs: outcome, setState, sweep, match', async () => {
      const s = await connectedStation();
      const viaOutcome = (await insert(newStart(s.stationId))).command;
      const a = await claimOk(viaOutcome, s);
      expect(await payloadOf(viaOutcome.id)).toEqual({}); // scrubbed by the claim already
      await repo.withTransaction((tx) =>
        tx.applyOutcome({ commandId: viaOutcome.id, attemptId: a.attemptId, outcome: 'Rejected', responsePayload: null, respondedAt: at(2_000) }),
      );
      expect(await payloadOf(viaOutcome.id)).toEqual({});
      const viaSet = (await insert(newStart(s.stationId))).command;
      await repo.withTransaction((tx) => tx.setState(viaSet.id, 'Expired', viaSet.rowVersion, at(1)));
      expect(await payloadOf(viaSet.id)).toEqual({});
    });
  });
});
