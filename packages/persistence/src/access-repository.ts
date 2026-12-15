import type { DriverView, IdTagView } from '@csms/contracts';
import {
  NotFoundError,
  TagAlreadyEnrolledError,
  VersionConflictError,
  type AccessRepository,
  type TagForAuthorization,
} from '@csms/domain-access';
import type { Pool, Queryable } from './db.js';
import { optimisticConflicts } from './telemetry.js';

interface DriverRow {
  id: string;
  display_name: string;
  active: boolean;
  row_version: number;
  created_at: Date;
}
interface TagRow {
  id: string;
  driver_id: string;
  hint: string;
  blocked: boolean;
  row_version: number;
  created_at: Date;
}

const DRIVER_COLUMNS = 'id, display_name, active, row_version, created_at';
// tag_hmac is deliberately not selected: it never leaves the persistence layer.
const TAG_COLUMNS = 'id, driver_id, hint, blocked, row_version, created_at';

const driverView = (r: DriverRow): DriverView => ({
  id: r.id,
  displayName: r.display_name,
  active: r.active,
  rowVersion: r.row_version,
  createdAt: r.created_at.toISOString(),
});
const tagView = (r: TagRow): IdTagView => ({
  id: r.id,
  driverId: r.driver_id,
  hint: r.hint,
  blocked: r.blocked,
  rowVersion: r.row_version,
  createdAt: r.created_at.toISOString(),
});

/** Attempts to create a driver whose group token is unique. */
const GROUP_TOKEN_ATTEMPTS = 3;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Optimistic update (L2). Zero rows means either missing or a stale version; one extra read tells which. */
async function versionedUpdate<R>(
  q: Queryable,
  table: string,
  what: string,
  id: string,
  setSql: string,
  value: unknown,
  expectedVersion: number,
  columns: string,
): Promise<R> {
  if (!UUID.test(id)) throw new NotFoundError(what);
  const { rows } = await q.query<R & object>(
    `UPDATE ${table} SET ${setSql} = $2, row_version = row_version + 1, updated_at = now()
      WHERE id = $1 AND row_version = $3 RETURNING ${columns}`,
    [id, value, expectedVersion],
  );
  if (rows[0]) return rows[0];
  const exists = await q.query(`SELECT 1 FROM ${table} WHERE id = $1`, [id]);
  if (exists.rowCount) optimisticConflicts.add(1, { type: 'access' });
  throw exists.rowCount ? new VersionConflictError(what) : new NotFoundError(what);
}

export class PgAccessRepository implements AccessRepository {
  constructor(private readonly pool: Pool) {}

  async createDriver(displayName: string): Promise<DriverView> {
    // The group token is the last 20 hex characters of the new UUID (generated column). A collision is not expected
    // (about 74 random bits); if it happens the insert gets a new UUID (ADR 0009 D5).
    for (let attempt = 1; ; attempt++) {
      try {
        const { rows } = await this.pool.query<DriverRow>(
          `INSERT INTO access.driver (display_name) VALUES ($1) RETURNING ${DRIVER_COLUMNS}`,
          [displayName],
        );
        return driverView(rows[0]!);
      } catch (err) {
        const e = err as { code?: string; constraint?: string };
        if (e.code === '23505' && e.constraint === 'driver_group_token_unique' && attempt < GROUP_TOKEN_ATTEMPTS) continue;
        throw err;
      }
    }
  }

  async getDriver(id: string): Promise<DriverView | null> {
    if (!UUID.test(id)) return null;
    const { rows } = await this.pool.query<DriverRow>(`SELECT ${DRIVER_COLUMNS} FROM access.driver WHERE id = $1`, [id]);
    return rows[0] ? driverView(rows[0]) : null;
  }

  async listDrivers(limit: number, after?: string): Promise<DriverView[]> {
    const { rows } = await this.pool.query<DriverRow>(
      `SELECT ${DRIVER_COLUMNS} FROM access.driver
        WHERE ($1::uuid IS NULL OR id > $1::uuid) ORDER BY id LIMIT $2`,
      [after ?? null, limit],
    );
    return rows.map(driverView);
  }

  async setDriverActive(id: string, active: boolean, expectedVersion: number): Promise<DriverView> {
    const row = await versionedUpdate<DriverRow>(
      this.pool, 'access.driver', 'Driver', id, 'active', active, expectedVersion, DRIVER_COLUMNS,
    );
    return driverView(row);
  }

  async enrolTag(driverId: string, tagHash: string, hint: string): Promise<IdTagView> {
    if (!UUID.test(driverId)) throw new NotFoundError('Driver');
    try {
      const { rows } = await this.pool.query<TagRow>(
        `INSERT INTO access.id_tag (driver_id, tag_hmac, hint) VALUES ($1, $2, $3) RETURNING ${TAG_COLUMNS}`,
        [driverId, tagHash, hint],
      );
      return tagView(rows[0]!);
    } catch (err) {
      const e = err as { code?: string; constraint?: string };
      if (e.code === '23505' && e.constraint === 'id_tag_hmac_unique') throw new TagAlreadyEnrolledError();
      if (e.code === '23503') throw new NotFoundError('Driver');
      throw err;
    }
  }

  async listTags(driverId: string): Promise<IdTagView[]> {
    if (!UUID.test(driverId)) return [];
    const { rows } = await this.pool.query<TagRow>(
      `SELECT ${TAG_COLUMNS} FROM access.id_tag WHERE driver_id = $1 ORDER BY created_at, id`,
      [driverId],
    );
    return rows.map(tagView);
  }

  async setTagBlocked(id: string, blocked: boolean, expectedVersion: number): Promise<IdTagView> {
    const row = await versionedUpdate<TagRow>(
      this.pool, 'access.id_tag', 'Tag', id, 'blocked', blocked, expectedVersion, TAG_COLUMNS,
    );
    return tagView(row);
  }

  async findTagForAuthorization(tagHash: string): Promise<TagForAuthorization | null> {
    const { rows } = await this.pool.query<{ blocked: boolean; active: boolean; driver_id: string; group_token: string }>(
      `SELECT t.blocked, d.active, d.id AS driver_id, d.group_token FROM access.id_tag t JOIN access.driver d ON d.id = t.driver_id
        WHERE t.tag_hmac = $1`,
      [tagHash],
    );
    const r = rows[0];
    return r ? { blocked: r.blocked, driverActive: r.active, driverId: r.driver_id, driverGroupToken: r.group_token } : null;
  }

  /** Demo seeding only: create or reset a driver and its tag to a known state. */
  async upsertDemoDriverWithTag(
    driverId: string,
    displayName: string,
    active: boolean,
    tagHash: string,
    hint: string,
    blocked: boolean,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO access.driver (id, display_name, active) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name, active = EXCLUDED.active,
         row_version = access.driver.row_version + 1, updated_at = now()
       WHERE (access.driver.display_name, access.driver.active) IS DISTINCT FROM (EXCLUDED.display_name, EXCLUDED.active)`,
      [driverId, displayName, active],
    );
    await this.pool.query(
      `INSERT INTO access.id_tag (driver_id, tag_hmac, hint, blocked) VALUES ($1, $2, $3, $4)
       ON CONFLICT (tag_hmac) DO UPDATE SET driver_id = EXCLUDED.driver_id, blocked = EXCLUDED.blocked,
         row_version = access.id_tag.row_version + 1, updated_at = now()
       WHERE (access.id_tag.driver_id, access.id_tag.blocked) IS DISTINCT FROM (EXCLUDED.driver_id, EXCLUDED.blocked)`,
      [driverId, tagHash, hint, blocked],
    );
  }
}
