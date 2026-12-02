import { Writable } from 'node:stream';
import { createLogger } from '@csms/observability';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedAccess, SEED_DRIVERS } from '../../apps/charging-control/src/seed-access.js';
import { TestCharger } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { BOOT_PAYLOAD, TEST_PEPPER, operator, startControl, startGateway } from '../support/stack.js';

describe('Access module and Authorize end to end', () => {
  let db: TestDatabase;
  let control: Awaited<ReturnType<typeof startControl>>;
  let gw: Awaited<ReturnType<typeof startGateway>>;
  let op: ReturnType<typeof operator>;
  const logs: string[] = [];
  let n = 0;
  const RAW_TAGS: string[] = [];
  const tag = () => {
    const t = `RAWTAG${String(++n).padStart(4, '0')}XY`;
    RAW_TAGS.push(t);
    return t;
  };

  beforeAll(async () => {
    db = await createTestDatabase();
    // Capture every log line from Control and the gateway at the most verbose level.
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

  const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as Record<string, unknown> });
  const createDriver = async (displayName = 'Alice') => json(await op.call('POST', '/api/v1/drivers', { displayName }));
  const enrol = async (driverId: string, idTag: string) => json(await op.call('POST', `/api/v1/drivers/${driverId}/tags`, { idTag }));

  async function charger() {
    const stationId = `AUTH-${++n}`;
    const { password } = await op.createStation(stationId);
    const c = await TestCharger.connect(gw.port, stationId, password);
    return c;
  }

  describe('operator API', () => {
    it('creates, lists and reads drivers; enrolls a tag and returns only the masked hint', async () => {
      const d = await createDriver('Alice');
      expect(d.status).toBe(201);
      expect(d.body).toMatchObject({ displayName: 'Alice', active: true, rowVersion: 1 });
      const raw = tag();
      const t = await enrol(d.body['id'] as string, raw.toLowerCase());
      expect(t.status).toBe(201);
      expect(t.body).toMatchObject({ hint: `****${raw.slice(-4)}`, blocked: false, rowVersion: 1 });
      const read = await json(await op.call('GET', `/api/v1/drivers/${d.body['id'] as string}`));
      expect(read.body['tags']).toHaveLength(1);
      const list = await json(await op.call('GET', '/api/v1/drivers?limit=200'));
      expect((list.body['items'] as unknown[]).length).toBeGreaterThanOrEqual(1);
      const { rows } = await db.pool.query('SELECT tag_hmac, hint FROM access.id_tag');
      expect(JSON.stringify(rows)).not.toContain(raw);
    });

    it('rejects a duplicate enrolment (case-insensitive) with 409 tag_exists', async () => {
      const a = await createDriver();
      const b = await createDriver();
      const raw = tag();
      expect((await enrol(a.body['id'] as string, raw)).status).toBe(201);
      const dup = await enrol(b.body['id'] as string, raw.toLowerCase());
      expect(dup.status).toBe(409);
      expect(dup.body).toMatchObject({ error: { code: 'tag_exists' } });
    });

    it('uses optimistic row versions for block, unblock and deactivate (L2)', async () => {
      const d = await createDriver();
      const t = await enrol(d.body['id'] as string, tag());
      const id = t.body['id'] as string;
      const blocked = await json(await op.call('POST', `/api/v1/tags/${id}/block`, { rowVersion: 1 }));
      expect(blocked).toMatchObject({ status: 200, body: { blocked: true, rowVersion: 2 } });
      const stale = await json(await op.call('POST', `/api/v1/tags/${id}/unblock`, { rowVersion: 1 }));
      expect(stale).toMatchObject({ status: 409, body: { error: { code: 'version_conflict' } } });
      const unblocked = await json(await op.call('POST', `/api/v1/tags/${id}/unblock`, { rowVersion: 2 }));
      expect(unblocked).toMatchObject({ status: 200, body: { blocked: false, rowVersion: 3 } });

      const deact = await json(await op.call('POST', `/api/v1/drivers/${d.body['id'] as string}/deactivate`, { rowVersion: 1 }));
      expect(deact).toMatchObject({ status: 200, body: { active: false, rowVersion: 2 } });
      const again = await json(await op.call('POST', `/api/v1/drivers/${d.body['id'] as string}/deactivate`, { rowVersion: 1 }));
      expect(again.status).toBe(409);
    });

    it('returns 404 for unknown drivers and tags and 400 for bad input', async () => {
      const missing = '00000000-0000-4000-8000-00000000ffff';
      expect((await op.call('GET', `/api/v1/drivers/${missing}`)).status).toBe(404);
      expect((await op.call('POST', `/api/v1/drivers/${missing}/tags`, { idTag: tag() })).status).toBe(404);
      expect((await op.call('POST', `/api/v1/tags/${missing}/block`, { rowVersion: 1 })).status).toBe(404);
      expect((await op.call('POST', '/api/v1/drivers', { displayName: '' })).status).toBe(400);
      expect((await op.call('GET', '/api/v1/drivers/not-a-uuid')).status).toBe(400);
      const d = await createDriver();
      expect((await enrol(d.body['id'] as string, 'x'.repeat(21))).status).toBe(400);
    });
  });

  describe('Authorize over OCPP', () => {
    it('Accepted for an enrolled tag of an active driver (case-insensitive)', async () => {
      const d = await createDriver();
      const raw = tag();
      await enrol(d.body['id'] as string, raw);
      const c = await charger();
      await c.call('BootNotification', BOOT_PAYLOAD);
      expect((await c.call('Authorize', { idTag: raw.toLowerCase() }))[2]).toEqual({ idTagInfo: { status: 'Accepted' } });
      c.close();
    });

    it('Invalid for unknown, blocked, and deactivated-driver tags (ADR 0006 F1)', async () => {
      const unknown = tag();
      const blockedTag = tag();
      const deactivatedTag = tag();
      const d1 = await createDriver();
      const t1 = await enrol(d1.body['id'] as string, blockedTag);
      await op.call('POST', `/api/v1/tags/${t1.body['id'] as string}/block`, { rowVersion: 1 });
      const d2 = await createDriver();
      await enrol(d2.body['id'] as string, deactivatedTag);
      await op.call('POST', `/api/v1/drivers/${d2.body['id'] as string}/deactivate`, { rowVersion: 1 });

      const c = await charger();
      // FOLLOW-UP(ADR-0006 F1): blocked and deactivated must become Blocked when that status exists.
      for (const t of [unknown, blockedTag, deactivatedTag]) {
        expect((await c.call('Authorize', { idTag: t }))[2]).toEqual({ idTagInfo: { status: 'Invalid' } });
      }
      c.close();
    });

    it('CALLERROR InternalError when Control is down', async () => {
      const ownDb = await createTestDatabase();
      const ownControl = await startControl(ownDb.pool);
      const ownGw = await startGateway(ownControl.url);
      const o = operator(ownControl.url);
      const { password } = await o.createStation('DOWN-1');
      const c = await TestCharger.connect(ownGw.port, 'DOWN-1', password);
      await ownControl.app.close();
      const reply = await c.call('Authorize', { idTag: 'ANY' }, 'a1');
      expect(reply.slice(0, 3)).toEqual([4, 'a1', 'InternalError']);
      c.close();
      await ownGw.server.stop();
      await ownDb.drop();
    });

    it('never writes a raw tag to any log line or response', async () => {
      // Every tag used in this file, including in failing paths above.
      const all = logs.join('');
      expect(all.length).toBeGreaterThan(0);
      for (const raw of RAW_TAGS) {
        expect(all).not.toContain(raw);
        expect(all).not.toContain(raw.toLowerCase());
      }
    });
  });

  describe('demo seed', () => {
    it('seeds idempotently and the demo tags authorize as documented', async () => {
      expect(await seedAccess(db.pool, TEST_PEPPER)).toBe(SEED_DRIVERS.length);
      expect(await seedAccess(db.pool, TEST_PEPPER)).toBe(SEED_DRIVERS.length);
      const c = await charger();
      const expected: Record<string, string> = { DEMOTAG001: 'Accepted', DEMOTAG002: 'Invalid', DEMOTAG003: 'Invalid' };
      for (const d of SEED_DRIVERS) {
        expect((await c.call('Authorize', { idTag: d.idTag }))[2]).toEqual({ idTagInfo: { status: expected[d.idTag] } });
      }
      const { rows } = await db.pool.query("SELECT count(*)::int AS n FROM access.driver WHERE id::text LIKE '00000000-0000-4000-8000-%'");
      expect(rows[0].n).toBe(SEED_DRIVERS.length);
      c.close();
    });
  });
});
