import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_MIGRATIONS_DIR, migrate } from '@csms/persistence';
import { createTestDatabase, type TestDatabase } from '../support/db.js';

describe('migrator', () => {
  let db: TestDatabase;
  beforeAll(async () => void (db = await createTestDatabase({ migrate: false })));
  afterAll(async () => db.drop());

  it('applies migrations once, is idempotent, and tolerates concurrent runners', async () => {
    const runs = await Promise.all([migrate(db.pool), migrate(db.pool), migrate(db.pool)]);
    const appliedCount = runs.reduce((n, r) => n + r.applied.length, 0);
    const files = (await readdir(DEFAULT_MIGRATIONS_DIR)).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
    expect(appliedCount).toBe(files.length); // each file applied exactly once; the advisory lock serialized the runners
    const again = await migrate(db.pool);
    expect(again.applied).toEqual([]);
    expect(again.alreadyApplied).toEqual(files);
    const { rows } = await db.pool.query("SELECT to_regclass('station.boot_event') AS t");
    expect(rows[0].t).not.toBeNull();
  });

  it('refuses to run when an applied migration file was modified', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mig-'));
    await writeFile(path.join(dir, '0001_x.sql'), 'CREATE TABLE public.t1 (id int);');
    await migrate(db.pool, dir);
    await writeFile(path.join(dir, '0001_x.sql'), 'CREATE TABLE public.t1 (id int, extra int);');
    await expect(migrate(db.pool, dir)).rejects.toThrow(/modified after being applied/);
  });

  it('rolls a failing migration back completely and does not record it', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mig-'));
    await writeFile(path.join(dir, '0001_bad.sql'), 'CREATE TABLE public.half (id int); SELECT 1/0;');
    await expect(migrate(db.pool, dir)).rejects.toThrow(/0001_bad.sql failed/);
    const { rows } = await db.pool.query("SELECT to_regclass('public.half') AS t");
    expect(rows[0].t).toBeNull();
    const rec = await db.pool.query("SELECT 1 FROM public.schema_migrations WHERE version = '0001_bad.sql'");
    expect(rec.rowCount).toBe(0);
  });
});

describe('migration 0006 on a database with Phase 2 data (ADR 0007 T5)', () => {
  let db: TestDatabase;
  beforeAll(async () => void (db = await createTestDatabase({ migrate: false })));
  afterAll(async () => db.drop());

  const HASH = 'a'.repeat(64);
  const insert16 = (connectorId: number, startedAt: string) =>
    db.pool.query(
      `INSERT INTO session.charging_session (station_id, connector_id, id_tag_hash, id_tag_hint, authorization_status,
         started_at, meter_start_wh, start_connection_id, start_ocpp_message_id, received_at)
       VALUES ('MIG-1', $1, $2, '****AAAA', 'Accepted', $3, 100, '11111111-1111-4111-8111-111111111111', 'm', now())
       RETURNING transaction_id`,
      [connectorId, HASH, startedAt],
    );

  it('keeps Phase 2 rows readable, keeps the 1.6 insert path working and enforces the version shape', async () => {
    // Apply 0001..0005 only (same files, same checksums), then write Phase 2 data.
    const files = (await readdir(DEFAULT_MIGRATIONS_DIR)).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
    const phase2 = await mkdtemp(path.join(tmpdir(), 'mig-p2-'));
    for (const f of files.filter((f) => f < '0006')) await writeFile(path.join(phase2, f), await readFile(path.join(DEFAULT_MIGRATIONS_DIR, f)));
    await migrate(db.pool, phase2);
    await db.pool.query(`INSERT INTO station.station (station_id, registration_status) VALUES ('MIG-1', 'Accepted')`);
    await db.pool.query(`INSERT INTO station.connector (station_id, connector_id) VALUES ('MIG-1', 1), ('MIG-1', 2)`);
    const before = (await insert16(1, '2026-12-01T10:00:00Z')).rows[0].transaction_id as number;

    const result = await migrate(db.pool);
    expect(result.applied).toContain('0006_session_generalize.sql');

    const old = await db.pool.query('SELECT ocpp_version, transaction_id, external_transaction_id, evse_id FROM session.charging_session');
    expect(old.rows).toEqual([{ ocpp_version: '1.6', transaction_id: before, external_transaction_id: null, evse_id: null }]);
    // The unchanged 1.6 insert (Phase 2 SQL) still works and still draws from the sequence.
    const after = (await insert16(2, '2026-12-01T11:00:00Z')).rows[0].transaction_id as number;
    expect(after).toBeGreaterThan(before);

    // 2.0.1 rows need the station transaction id and no CSMS integer id.
    const insert201 = (cols: string, vals: string) =>
      db.pool.query(
        `INSERT INTO session.charging_session (station_id, ocpp_version, started_at, start_connection_id, start_ocpp_message_id, received_at${cols})
         VALUES ('MIG-1', '2.0.1', now(), '11111111-1111-4111-8111-111111111111', 'm', now()${vals})`,
      );
    await insert201(', transaction_id, connector_id, evse_id, external_transaction_id', ', NULL, NULL, 1, \'tx-1\'');
    await expect(insert201(', connector_id, evse_id, external_transaction_id', ', NULL, 1, \'tx-2\'')).rejects.toThrow(/charging_session_version_shape/);
    await expect(insert201(', transaction_id', ', NULL')).rejects.toThrow(/charging_session_version_shape/);
    await expect(insert201(', transaction_id, connector_id, external_transaction_id', ", NULL, NULL, 'tx-1'")).rejects.toThrow(
      /charging_session_external_transaction/,
    );
    // A 1.6 row without a tag is still refused.
    await expect(
      db.pool.query(
        `INSERT INTO session.charging_session (station_id, connector_id, started_at, meter_start_wh, start_connection_id, start_ocpp_message_id, received_at)
         VALUES ('MIG-1', 1, now(), 1, '11111111-1111-4111-8111-111111111111', 'm', now())`,
      ),
    ).rejects.toThrow(/charging_session_version_shape/);
  });
});
