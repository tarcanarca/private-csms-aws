import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { deriveDriverGroupToken } from '@csms/domain-access';
import { pickAuthorizationEvidence } from '@csms/domain-reservations';
import { createLogger } from '@csms/observability';
import { DEFAULT_MIGRATIONS_DIR, migrate, PgAccessRepository, PgAuthorizationEvidenceRepository, type Pool } from '@csms/persistence';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestCharger } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { operator, startControl, startGateway } from '../support/stack.js';

// ADR 0009 D5 (driver group token) and D7 (authorization evidence), Phase 5 task 2.
const WAIT = { timeout: 10_000, interval: 50 };
const BOOT_201 = { reason: 'PowerUp', chargingStation: { vendorName: 'ACME', model: 'Z2' } };
const SEEDED = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003'];

describe('migration 0010 on a database with existing drivers (ADR 0009 D5)', () => {
  let db: TestDatabase;
  beforeAll(async () => void (db = await createTestDatabase({ migrate: false })));
  afterAll(async () => db.drop());

  it('backfills every existing driver with the derived token, and the previous release keeps inserting drivers', async () => {
    const files = (await readdir(DEFAULT_MIGRATIONS_DIR)).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
    const before = await mkdtemp(path.join(tmpdir(), 'mig-p5-'));
    for (const f of files.filter((f) => f < '0010')) await writeFile(path.join(before, f), await readFile(path.join(DEFAULT_MIGRATIONS_DIR, f)));
    await migrate(db.pool, before);
    // The seeded demo drivers differ only in their last characters: the reason the token uses the LAST 20.
    for (const id of SEEDED) await db.pool.query(`INSERT INTO access.driver (id, display_name) VALUES ($1, 'seeded')`, [id]);

    const result = await migrate(db.pool);
    expect(result.applied).toContain('0010_driver_group_token_authorization_evidence.sql');
    const { rows } = await db.pool.query<{ id: string; group_token: string }>('SELECT id, group_token FROM access.driver ORDER BY id');
    expect(rows.map((r) => r.id)).toEqual(SEEDED);
    expect(new Set(rows.map((r) => r.group_token)).size).toBe(3);
    for (const r of rows) expect(r.group_token).toBe(deriveDriverGroupToken(r.id));

    // The insert statement of the previous release (no group_token column) still works.
    const created = await db.pool.query<{ id: string; group_token: string }>(
      `INSERT INTO access.driver (display_name) VALUES ('after') RETURNING id, group_token`,
    );
    expect(created.rows[0]!.group_token).toBe(deriveDriverGroupToken(created.rows[0]!.id));
    expect(created.rows[0]!.group_token).toMatch(/^[0-9A-F]{20}$/);
  });

  it('the token cannot be written and is unique', async () => {
    await expect(db.pool.query(`INSERT INTO access.driver (display_name, group_token) VALUES ('x', 'ABCDEFABCDEFABCDEFAB')`)).rejects.toThrow(
      /non-DEFAULT value into column "group_token"/,
    );
    // Two UUIDs that end in the same 20 hexadecimal characters give the same token: the constraint refuses the second.
    await db.pool.query(`INSERT INTO access.driver (id, display_name) VALUES ('00000000-0000-4000-8a1b-c3d4e5f60718', 'one')`);
    await expect(
      db.pool.query(`INSERT INTO access.driver (id, display_name) VALUES ('ffffffff-ffff-4000-8a1b-c3d4e5f60718', 'two')`),
    ).rejects.toThrow(/driver_group_token_unique/);
  });
});

describe('PgAccessRepository.createDriver and the group token', () => {
  let db: TestDatabase;
  beforeAll(async () => void (db = await createTestDatabase()));
  afterAll(async () => db.drop());

  const collidingPool = (failures: number): { pool: Pool; queries: () => number } => {
    let n = 0;
    const pool = new Proxy(db.pool, {
      get(target, prop, receiver) {
        if (prop !== 'query') return Reflect.get(target, prop, receiver);
        return (...args: unknown[]) => {
          n++;
          if (n <= failures) return Promise.reject(Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'driver_group_token_unique' }));
          return (target.query as (...a: unknown[]) => unknown)(...args);
        };
      },
    }) as Pool;
    return { pool, queries: () => n };
  };

  it('retries a token collision with a new UUID', async () => {
    const { pool, queries } = collidingPool(2);
    const driver = await new PgAccessRepository(pool).createDriver('Retry');
    expect(driver.displayName).toBe('Retry');
    expect(queries()).toBe(3);
  });
  it('gives up after three attempts and does not retry another error', async () => {
    const stuck = collidingPool(10);
    await expect(new PgAccessRepository(stuck.pool).createDriver('Stuck')).rejects.toThrow('duplicate key');
    expect(stuck.queries()).toBe(3);
    const other = new Proxy(db.pool, {
      get: (t, p, r) => (p === 'query' ? () => Promise.reject(Object.assign(new Error('boom'), { code: '08006' })) : Reflect.get(t, p, r)),
    }) as Pool;
    await expect(new PgAccessRepository(other).createDriver('Other')).rejects.toThrow('boom');
  });
});

describe('authorization evidence repository against PostgreSQL (ADR 0009 D7)', () => {
  let db: TestDatabase;
  let repo: PgAuthorizationEvidenceRepository;
  const CONN_A = '11111111-1111-4111-8111-111111111111';
  const CONN_B = '22222222-2222-4222-8222-222222222222';
  const CONN_C = '44444444-4444-4444-8444-444444444444';
  const T0 = new Date('2027-01-01T10:00:00Z');
  const at = (s: number) => new Date(T0.getTime() + s * 1000).toISOString();
  let driverId: string;
  let token: string;
  let sessionSeq = 0;

  beforeAll(async () => {
    db = await createTestDatabase();
    repo = new PgAuthorizationEvidenceRepository(db.pool);
    await db.pool.query(`INSERT INTO station.station (station_id) VALUES ('EV-1'), ('EV-2')`);
    const d = await db.pool.query<{ id: string; group_token: string }>(`INSERT INTO access.driver (display_name) VALUES ('Evidence') RETURNING id, group_token`);
    driverId = d.rows[0]!.id;
    token = d.rows[0]!.group_token;
  });
  afterAll(async () => db.drop());

  const evidence = (over: Partial<Parameters<typeof repo.record>[0]> = {}) => ({
    stationId: 'EV-1', connectionId: CONN_A, ocppMessageId: 'm1', driverId, driverGroupToken: token,
    authorizedAt: at(0), expiresAt: at(300), ...over,
  });
  /** A real session row to consume evidence with (the column references charging_session). */
  async function session(stationId = 'EV-1'): Promise<string> {
    const connector = ++sessionSeq;
    await db.pool.query(`INSERT INTO station.connector (station_id, connector_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [stationId, connector]);
    const { rows } = await db.pool.query<{ id: string }>(
      `INSERT INTO session.charging_session (station_id, connector_id, id_tag_hash, id_tag_hint, authorization_status, started_at,
         meter_start_wh, start_connection_id, start_ocpp_message_id, received_at)
       VALUES ($1, $2, $3, '****AAAA', 'Accepted', now(), 1, $4, 'm', now()) RETURNING id`,
      [stationId, connector, 'a'.repeat(64), CONN_A],
    );
    return rows[0]!.id;
  }

  it('is idempotent on station, connection and message id, and a resend does not extend the window', async () => {
    const first = await repo.record(evidence({ ocppMessageId: 'idem' }));
    expect(first.created).toBe(true);
    const resend = await repo.record(evidence({ ocppMessageId: 'idem', authorizedAt: at(100), expiresAt: at(400) }));
    expect(resend.created).toBe(false);
    expect(resend.evidence).toEqual(first.evidence);
    const other = await repo.record(evidence({ ocppMessageId: 'idem', connectionId: CONN_B }));
    expect(other.created).toBe(true);
  });

  it('lists only open evidence of one connection: not expired, not consumed, not invalidated', async () => {
    const live = (await repo.record(evidence({ ocppMessageId: 'l-live', stationId: 'EV-2' }))).evidence;
    const expired = (await repo.record(evidence({ ocppMessageId: 'l-expired', stationId: 'EV-2', expiresAt: at(10) }))).evidence;
    const consumed = (await repo.record(evidence({ ocppMessageId: 'l-consumed', stationId: 'EV-2' }))).evidence;
    expect(await repo.consume(consumed.id, await session('EV-2'), at(1))).toBe(true);
    await repo.record(evidence({ ocppMessageId: 'l-other-conn', stationId: 'EV-2', connectionId: CONN_B }));
    const open = await repo.listOpen('EV-2', CONN_A, at(60));
    expect(open.map((e) => e.id)).toEqual([live.id]);
    expect(open.map((e) => e.id)).not.toContain(expired.id);
    // At the expiry instant evidence is no longer open.
    expect((await repo.listOpen('EV-2', CONN_A, at(300))).map((e) => e.id)).toEqual([]);
  });

  it('consumes at most once, even when two callers race', async () => {
    const e = (await repo.record(evidence({ ocppMessageId: 'race' }))).evidence;
    const [s1, s2] = [await session(), await session()];
    const results = await Promise.all([repo.consume(e.id, s1, at(5)), repo.consume(e.id, s2, at(5))]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const { rows } = await db.pool.query<{ consumed_session_id: string }>('SELECT consumed_session_id FROM access.authorization_evidence WHERE id = $1', [e.id]);
    expect([s1, s2]).toContain(rows[0]!.consumed_session_id);
    expect(await repo.consume(e.id, s1, at(6))).toBe(false);
  });

  it('refuses to consume expired or invalidated evidence', async () => {
    const expired = (await repo.record(evidence({ ocppMessageId: 'c-exp', expiresAt: at(10) }))).evidence;
    expect(await repo.consume(expired.id, await session(), at(10))).toBe(false);
    const closed = (await repo.record(evidence({ ocppMessageId: 'c-closed' }))).evidence;
    await repo.invalidateForConnection('EV-1', CONN_A, at(20));
    expect(await repo.consume(closed.id, await session(), at(21))).toBe(false);
  });

  it('invalidation closes the open rows of one connection only, once', async () => {
    await repo.record(evidence({ stationId: 'EV-2', ocppMessageId: 'i-1', connectionId: CONN_C }));
    await repo.record(evidence({ stationId: 'EV-2', ocppMessageId: 'i-2', connectionId: CONN_C }));
    const otherStation = (await repo.record(evidence({ stationId: 'EV-1', ocppMessageId: 'i-3', connectionId: CONN_C }))).evidence;
    expect(await repo.invalidateForConnection('EV-2', CONN_C, at(30))).toBe(2);
    expect(await repo.invalidateForConnection('EV-2', CONN_C, at(31))).toBe(0);
    expect((await repo.listOpen('EV-2', CONN_C, at(40))).map((e) => e.id)).toEqual([]);
    expect((await repo.listOpen('EV-1', CONN_C, at(40))).map((e) => e.id)).toContain(otherStation.id);
  });

  it('two live authorizations on a connection are ambiguous; consuming one makes the other usable', async () => {
    const [a, b] = [
      (await repo.record(evidence({ stationId: 'EV-2', connectionId: '33333333-3333-4333-8333-333333333333', ocppMessageId: 'p-1' }))).evidence,
      (await repo.record(evidence({ stationId: 'EV-2', connectionId: '33333333-3333-4333-8333-333333333333', ocppMessageId: 'p-2', authorizedAt: at(5), expiresAt: at(305) }))).evidence,
    ];
    const both = await repo.listOpen('EV-2', '33333333-3333-4333-8333-333333333333', at(10));
    expect(pickAuthorizationEvidence(both, new Date(at(10)))).toEqual({ kind: 'ambiguous' });
    expect(await repo.consume(a.id, await session('EV-2'), at(10))).toBe(true);
    const one = await repo.listOpen('EV-2', '33333333-3333-4333-8333-333333333333', at(11));
    expect(pickAuthorizationEvidence(one, new Date(at(11)))).toMatchObject({ kind: 'unique', evidence: { id: b.id } });
  });

  it('rejects a window that does not end after it starts, and a consumed row without a session', async () => {
    await expect(repo.record(evidence({ ocppMessageId: 'bad', expiresAt: at(0) }))).rejects.toThrow(/authorization_evidence_window/);
    const e = (await repo.record(evidence({ ocppMessageId: 'bad-2' }))).evidence;
    await expect(db.pool.query(`UPDATE access.authorization_evidence SET consumed_at = now() WHERE id = $1`, [e.id])).rejects.toThrow(
      /authorization_evidence_consumed/,
    );
  });
});

describe('Authorize evidence end to end through the gateway (OCPP 2.0.1)', () => {
  let db: TestDatabase;
  let control: Awaited<ReturnType<typeof startControl>>;
  let gw: Awaited<ReturnType<typeof startGateway>>;
  let op: ReturnType<typeof operator>;
  const logs: string[] = [];
  let n = 0;
  const RAW = `RAWEVID${Date.now() % 100000}XY`;

  beforeAll(async () => {
    db = await createTestDatabase();
    const sink = new Writable({ write: (c: Buffer, _e, cb) => void (logs.push(c.toString()), cb()) });
    const logger = createLogger('test', 'trace', sink);
    control = await startControl(db.pool, { logger });
    gw = await startGateway(control.url, {}, { logger });
    op = operator(control.url);
  });
  afterAll(async () => {
    await gw.server.stop();
    await control.app.close();
    await db.drop();
  });

  async function driverWithTag(raw: string) {
    const d = (await (await op.call('POST', '/api/v1/drivers', { displayName: 'Evidence' })).json()) as { id: string };
    expect((await op.call('POST', `/api/v1/drivers/${d.id}/tags`, { idTag: raw })).status).toBe(201);
    return d.id;
  }
  async function charger(protocols: string[] = ['ocpp2.0.1']) {
    const stationId = `EVID-${++n}`;
    const { password } = await op.createStation(stationId);
    const c = await TestCharger.connect(gw.port, stationId, password, { protocols });
    return { stationId, c };
  }
  const evidenceOf = async (stationId: string) =>
    (await db.pool.query(`SELECT * FROM access.authorization_evidence WHERE station_id = $1 ORDER BY created_at`, [stationId])).rows;

  it('stores the driver and the group token for an accepted authorization, before the answer, and never the raw tag', async () => {
    const driverId = await driverWithTag(RAW);
    const { stationId, c } = await charger();
    expect((await c.call('BootNotification', BOOT_201))[2]).toMatchObject({ status: 'Accepted' });
    const reply = await c.call('Authorize', { idToken: { idToken: RAW.toLowerCase(), type: 'ISO14443' } }, 'auth-1');
    expect(reply[2]).toEqual({ idTokenInfo: { status: 'Accepted' } });
    const rows = await evidenceOf(stationId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      station_id: stationId, ocpp_message_id: 'auth-1', driver_id: driverId, driver_group_token: deriveDriverGroupToken(driverId),
      consumed_at: null, consumed_session_id: null, invalidated_at: null,
    });
    expect(rows[0].expires_at.getTime() - rows[0].authorized_at.getTime()).toBe(300_000);
    expect(JSON.stringify(rows)).not.toContain(RAW);
    // The answer carries no group token yet: it is returned only when the driver has a reservation (a later task).
    expect(JSON.stringify(reply)).not.toContain(deriveDriverGroupToken(driverId));
    c.close();
  });

  it('a resend of the same Authorize leaves one row; a new message makes a second', async () => {
    await driverWithTag(`${RAW}B`);
    const { stationId, c } = await charger();
    const call = (id: string) => c.call('Authorize', { idToken: { idToken: `${RAW}B`, type: 'ISO14443' } }, id);
    await call('same');
    await call('same');
    expect(await evidenceOf(stationId)).toHaveLength(1);
    await call('other');
    expect(await evidenceOf(stationId)).toHaveLength(2);
    c.close();
  });

  it('stores nothing for OCPP 1.6, an unknown tag, a blocked tag or a token type that is not looked up', async () => {
    await driverWithTag(`${RAW}C`);
    const blockedDriver = await driverWithTag(`${RAW}D`);
    const listed = (await (await op.call('GET', `/api/v1/drivers/${blockedDriver}`)).json()) as { tags: Array<{ id: string; rowVersion: number }> };
    expect((await op.call('POST', `/api/v1/tags/${listed.tags[0]!.id}/block`, { rowVersion: listed.tags[0]!.rowVersion })).status).toBe(200);

    const v16 = await charger(['ocpp1.6']);
    expect((await v16.c.call('Authorize', { idTag: `${RAW}C` }))[2]).toEqual({ idTagInfo: { status: 'Accepted' } });
    v16.c.close();

    const v201 = await charger();
    for (const idToken of [{ idToken: 'NOSUCHTAG', type: 'ISO14443' }, { idToken: `${RAW}D`, type: 'ISO14443' }, { idToken: `${RAW}C`, type: 'KeyCode' }]) {
      expect((await v201.c.call('Authorize', { idToken }))[2]).toEqual({ idTokenInfo: { status: 'Invalid' } });
    }
    expect(await evidenceOf(v16.stationId)).toEqual([]);
    expect(await evidenceOf(v201.stationId)).toEqual([]);
    v201.c.close();
  });

  it('closes the evidence when the connection closes', async () => {
    await driverWithTag(`${RAW}E`);
    const { stationId, c } = await charger();
    await c.call('Authorize', { idToken: { idToken: `${RAW}E`, type: 'ISO14443' } }, 'e-1');
    c.close();
    await vi.waitFor(async () => {
      const rows = await evidenceOf(stationId);
      expect(rows[0]!.invalidated_at).not.toBeNull();
    }, WAIT);
  });

  it('fails the Authorize with InternalError when the evidence cannot be stored, instead of answering Accepted', async () => {
    await driverWithTag(`${RAW}F`);
    const { stationId, c } = await charger();
    await db.pool.query('ALTER TABLE access.authorization_evidence RENAME TO authorization_evidence_off');
    try {
      const reply = await c.call('Authorize', { idToken: { idToken: `${RAW}F`, type: 'ISO14443' } }, 'f-1');
      expect(reply[0]).toBe(4);
      expect(reply[2]).toBe('InternalError');
    } finally {
      await db.pool.query('ALTER TABLE access.authorization_evidence_off RENAME TO authorization_evidence');
    }
    // The station retries, and the retry succeeds and is recorded.
    expect((await c.call('Authorize', { idToken: { idToken: `${RAW}F`, type: 'ISO14443' } }, 'f-1'))[2]).toEqual({ idTokenInfo: { status: 'Accepted' } });
    expect(await evidenceOf(stationId)).toHaveLength(1);
    c.close();
  });

  it('neither the raw tags nor any group token appears in the logs of Control or the gateway', async () => {
    expect(logs.length).toBeGreaterThan(0);
    const all = logs.join('').toLowerCase();
    expect(all).not.toContain('rawevid');
    const { rows } = await db.pool.query<{ group_token: string }>('SELECT group_token FROM access.driver');
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(all).not.toContain(r.group_token.toLowerCase());
  });
});
