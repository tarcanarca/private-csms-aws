import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createPool, migrate, type Pool } from '@csms/persistence';

export const ADMIN_URL = process.env['TEST_DATABASE_ADMIN_URL'] ?? 'postgres://csms:csms@localhost:5433/postgres';

const MIGRATE_LOCK = 7_204_002;
export interface TestDatabase {
  url: string;
  pool: Pool;
  drop(): Promise<void>;
}

/** Creates an isolated, fully migrated database. Fails loudly (does not skip) if PostgreSQL is unreachable. */
export async function createTestDatabase(opts: { migrate?: boolean } = {}): Promise<TestDatabase> {
  const name = `csms_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  try {
    await admin.connect();
  } catch (err) {
    throw new Error(`Test PostgreSQL unreachable at ${ADMIN_URL}. Run "npm run db:up".`, { cause: err });
  }
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  const pool = createPool(url.toString(), 5);
  if (opts.migrate !== false) await migrateSerialized(pool);
  return {
    url: url.toString(),
    pool,
    async drop() {
      await pool.end();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await a.end();
    },
  };
}

export const COORDINATOR_ROLE = 'csms_coordinator';
/** Test-only password. The role is cluster-wide and the test PostgreSQL is bound to localhost (parity exception, rule E1: production sets the password out of band). */
const COORDINATOR_PASSWORD = 'coordinator-test-password';
const COORDINATOR_ALTER_LOCK = 7_204_001;
/**
 * Gives the NOLOGIN role from migration 0009 a login and password, and returns the connection URL of `databaseUrl`
 * for it. Idempotent. The role is cluster-wide and test files run in parallel, so the ALTER runs under an advisory
 * lock (taken on the admin database, shared by all files) and is retried on "tuple concurrently updated".
 */
export async function coordinatorLoginUrl(databaseUrl: string): Promise<string> {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  try {
    await admin.query('SELECT pg_advisory_lock($1)', [COORDINATOR_ALTER_LOCK]);
    try {
      const sql = `ALTER ROLE ${COORDINATOR_ROLE} LOGIN PASSWORD ${pg.escapeLiteral(COORDINATOR_PASSWORD)}`;
      for (let attempt = 1; ; attempt++) {
        try {
          await admin.query(sql);
          break;
        } catch (err) {
          if (attempt >= 5 || !/concurrently updated/.test((err as Error).message)) throw err;
          await new Promise((r) => setTimeout(r, 50 * attempt));
        }
      }
    } finally {
      await admin.query('SELECT pg_advisory_unlock($1)', [COORDINATOR_ALTER_LOCK]);
    }
  } finally {
    await admin.end();
  }
  const url = new URL(databaseUrl);
  url.username = COORDINATOR_ROLE;
  url.password = COORDINATOR_PASSWORD;
  return url.toString();
}

/**
 * Migration 0009 creates a cluster-wide role, but the migrator's advisory lock is per database, so test files
 * migrating their own databases in parallel race on that role. Serialize migrations across files with a lock on
 * the admin database (shared by all files). Held on its own connection until the migration finishes.
 */
async function migrateSerialized(pool: Pool): Promise<void> {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  try {
    await admin.query('SELECT pg_advisory_lock($1)', [MIGRATE_LOCK]);
    await migrate(pool);
  } finally {
    await admin.end(); // closing the session releases the lock
  }
}
