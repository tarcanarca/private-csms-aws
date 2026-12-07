import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { createTestDatabase, type TestDatabase } from '../support/db.js';

const PERMISSION_DENIED = /permission denied/;

describe('csms_coordinator role (migration 0009, ADR 0008)', () => {
  let db: TestDatabase;
  let client: pg.PoolClient;

  beforeAll(async () => {
    db = await createTestDatabase();
    await db.pool.query(
      `INSERT INTO messaging.outbox_event (aggregate_type, aggregate_id, event_type, payload)
       VALUES ('x', gen_random_uuid(), 'T', '{}')`,
    );
  });
  afterAll(async () => db.drop());

  async function begin(): Promise<void> {
    client = await db.pool.connect();
    await client.query('BEGIN');
    await client.query('SET ROLE csms_coordinator');
  }
  async function end(): Promise<void> {
    await client.query('ROLLBACK');
    client.release();
  }
  /** Each denied statement runs behind a savepoint so one failure does not abort the transaction. */
  async function denied(sql: string): Promise<void> {
    await client.query('SAVEPOINT s');
    await expect(client.query(sql)).rejects.toThrow(PERMISSION_DENIED);
    await client.query('ROLLBACK TO SAVEPOINT s');
  }

  it('can read and mark outbox events published, including FOR UPDATE SKIP LOCKED', async () => {
    await begin();
    try {
      const sel = await client.query('SELECT id FROM messaging.outbox_event');
      expect(sel.rowCount).toBe(1);
      const locked = await client.query(
        `SELECT id FROM messaging.outbox_event WHERE published_at IS NULL
         ORDER BY created_at, id LIMIT 10 FOR UPDATE SKIP LOCKED`,
      );
      expect(locked.rowCount).toBe(1);
      const upd = await client.query('UPDATE messaging.outbox_event SET published_at = now()');
      expect(upd.rowCount).toBe(1);
    } finally {
      await end();
    }
  });

  it('is denied everything else', async () => {
    await begin();
    try {
      await denied(
        `INSERT INTO messaging.outbox_event (aggregate_type, aggregate_id, event_type, payload)
         VALUES ('x', gen_random_uuid(), 'T', '{}')`,
      );
      await denied('DELETE FROM messaging.outbox_event');
      await denied("UPDATE messaging.outbox_event SET payload = '{}'");
      await denied("UPDATE messaging.outbox_event SET event_type = 'Y'");
      await denied('SELECT 1 FROM station.station');
      await denied('SELECT 1 FROM session.charging_session');
      await denied('SELECT 1 FROM session.meter_value');
      await denied('SELECT 1 FROM session.transaction_stream');
      await denied('SELECT 1 FROM messaging.inbox');
    } finally {
      await end();
    }
  });
});
