import { Writable } from 'node:stream';
import { createLogger } from '@csms/observability';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedAccess } from '../../apps/charging-control/src/seed-access.js';
import { TestCharger } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { TEST_PEPPER, operator, startControl, startGateway } from '../support/stack.js';

// ADR 0007 T1, T3, T4 and R4: OCPP 2.0.1 connection, BootNotification, Heartbeat and Authorize.
const V201 = { protocols: ['ocpp2.0.1'] };
const BOOT_201 = { reason: 'PowerUp', chargingStation: { vendorName: 'ACME', model: 'Z2', firmwareVersion: '2.0.0', modem: { iccid: '8931' } } };

describe('OCPP 2.0.1 Boot, Heartbeat and Authorize end to end', () => {
  let db: TestDatabase;
  let control: Awaited<ReturnType<typeof startControl>>;
  let gw: Awaited<ReturnType<typeof startGateway>>;
  let op: ReturnType<typeof operator>;
  const logs: string[] = [];
  let n = 0;
  const RAW_TAGS: string[] = [];
  const tag = () => {
    const t = `V201TAG${String(++n).padStart(4, '0')}XY`;
    RAW_TAGS.push(t);
    return t;
  };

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

  async function station(registrationStatus?: string) {
    const stationId = `V201-${++n}`;
    const { password } = await op.createStation(stationId, registrationStatus);
    return { stationId, password };
  }
  async function enrolledTag() {
    const driver = (await (await op.call('POST', '/api/v1/drivers', { displayName: 'V201' })).json()) as { id: string };
    const raw = tag();
    const res = await op.call('POST', `/api/v1/drivers/${driver.id}/tags`, { idTag: raw });
    expect(res.status).toBe(201);
    return { raw, driverId: driver.id, tag: (await res.json()) as { id: string; rowVersion: number } };
  }

  describe('subprotocol negotiation', () => {
    it('accepts ocpp2.0.1 alone', async () => {
      const { stationId, password } = await station();
      const c = await TestCharger.connect(gw.port, stationId, password, V201);
      expect(c.ws.protocol).toBe('ocpp2.0.1');
      c.close();
    });
    it('picks the first supported subprotocol in the station order', async () => {
      const { stationId, password } = await station();
      const a = await TestCharger.connect(gw.port, stationId, password, { protocols: ['ocpp2.0.1', 'ocpp1.6'] });
      expect(a.ws.protocol).toBe('ocpp2.0.1');
      a.close();
      const b = await TestCharger.connect(gw.port, stationId, password, { protocols: ['ocpp2.1', 'ocpp1.6', 'ocpp2.0.1'] });
      expect(b.ws.protocol).toBe('ocpp1.6');
      b.close();
    });
    it('refuses a station that offers only unsupported subprotocols (400)', async () => {
      const { stationId, password } = await station();
      expect(await TestCharger.connectExpectRefusal(gw.port, stationId, password, { protocols: ['ocpp2.1'] })).toBe(400);
    });
  });

  describe('BootNotification and Heartbeat', () => {
    it('persists an Accepted boot with protocol version 2.0.1 and answers Heartbeat', async () => {
      const { stationId, password } = await station();
      const c = await TestCharger.connect(gw.port, stationId, password, V201);
      const boot = await c.call('BootNotification', BOOT_201, 'b1');
      expect(boot[0]).toBe(3);
      expect(boot[2]).toMatchObject({ status: 'Accepted', interval: 300 });
      const view = await op.getStation(stationId);
      expect(view).toMatchObject({ protocolVersion: '2.0.1', vendor: 'ACME', model: 'Z2', firmwareVersion: '2.0.0', bootCount: 1 });
      const row = await db.pool.query('SELECT ocpp_version, protocol_payload FROM station.boot_event WHERE station_id = $1', [stationId]);
      expect(row.rows[0]).toMatchObject({ ocpp_version: '2.0.1', protocol_payload: { reason: 'PowerUp' } });
      const hb = await c.call('Heartbeat', {}, 'h1');
      expect(hb[0]).toBe(3);
      expect(typeof (hb[2] as { currentTime: string }).currentTime).toBe('string');
      c.close();
    });
    it('answers Pending and Rejected registrations and blocks later actions after Rejected', async () => {
      const pending = await station('Pending');
      const p = await TestCharger.connect(gw.port, pending.stationId, pending.password, V201);
      expect((await p.call('BootNotification', BOOT_201))[2]).toMatchObject({ status: 'Pending', interval: 60 });
      p.close();
      const rejected = await station('Rejected');
      const r = await TestCharger.connect(gw.port, rejected.stationId, rejected.password, V201);
      expect((await r.call('BootNotification', BOOT_201))[2]).toMatchObject({ status: 'Rejected' });
      expect((await r.call('Heartbeat', {}, 'h')).slice(0, 3)).toEqual([4, 'h', 'SecurityError']);
      r.close();
    });
    it('answers a schema violation with the 2.0.1 error code', async () => {
      const { stationId, password } = await station();
      const c = await TestCharger.connect(gw.port, stationId, password, V201);
      expect((await c.call('BootNotification', { reason: 'PowerUp' }, 'x')).slice(0, 3)).toEqual([4, 'x', 'OccurrenceConstraintViolation']);
      c.sendRaw('not json');
      expect((await c.next()).slice(0, 3)).toEqual([4, '-1', 'FormatViolation']);
      c.close();
    });
  });

  describe('Authorize (ADR 0007 R4)', () => {
    it('accepts an RFID token enrolled through the operator API, case-insensitively', async () => {
      const { raw } = await enrolledTag();
      const { stationId, password } = await station();
      const c = await TestCharger.connect(gw.port, stationId, password, V201);
      for (const type of ['ISO14443', 'ISO15693', 'Local', 'Central']) {
        expect((await c.call('Authorize', { idToken: { idToken: raw.toLowerCase(), type } }))[2]).toEqual({ idTokenInfo: { status: 'Accepted' } });
      }
      c.close();
    });
    it('answers Invalid for non-RFID token types, unknown tokens and blocked tags', async () => {
      const { raw, tag: t } = await enrolledTag();
      const { stationId, password } = await station();
      const c = await TestCharger.connect(gw.port, stationId, password, V201);
      for (const type of ['KeyCode', 'eMAID', 'MacAddress', 'NoAuthorization']) {
        expect((await c.call('Authorize', { idToken: { idToken: raw, type } }))[2]).toEqual({ idTokenInfo: { status: 'Invalid' } });
      }
      expect((await c.call('Authorize', { idToken: { idToken: tag(), type: 'ISO14443' } }))[2]).toEqual({ idTokenInfo: { status: 'Invalid' } });
      expect((await op.call('POST', `/api/v1/tags/${t.id}/block`, { rowVersion: t.rowVersion })).status).toBe(200);
      expect((await c.call('Authorize', { idToken: { idToken: raw, type: 'ISO14443' } }))[2]).toEqual({ idTokenInfo: { status: 'Invalid' } });
      c.close();
    });
    it('enrols tags of up to 36 characters and authorizes them over 2.0.1', async () => {
      const driver = (await (await op.call('POST', '/api/v1/drivers', { displayName: 'Long' })).json()) as { id: string };
      const long = `LONG${'7'.repeat(30)}XY`;
      RAW_TAGS.push(long);
      expect(long).toHaveLength(36);
      expect((await op.call('POST', `/api/v1/drivers/${driver.id}/tags`, { idTag: long })).status).toBe(201);
      expect((await op.call('POST', `/api/v1/drivers/${driver.id}/tags`, { idTag: `${long}Z` })).status).toBe(400);
      const { stationId, password } = await station();
      const c = await TestCharger.connect(gw.port, stationId, password, V201);
      expect((await c.call('Authorize', { idToken: { idToken: long, type: 'ISO14443' } }))[2]).toEqual({ idTokenInfo: { status: 'Accepted' } });
      c.close();
    });
    it('authorizes the demo tags on both protocols', async () => {
      await seedAccess(db.pool, TEST_PEPPER);
      const { stationId, password } = await station();
      const v201 = await TestCharger.connect(gw.port, stationId, password, V201);
      expect((await v201.call('Authorize', { idToken: { idToken: 'DEMOTAG001', type: 'ISO14443' } }))[2]).toEqual({ idTokenInfo: { status: 'Accepted' } });
      expect((await v201.call('Authorize', { idToken: { idToken: 'DEMOTAG002', type: 'ISO14443' } }))[2]).toEqual({ idTokenInfo: { status: 'Invalid' } });
      v201.close();
      const v16 = await TestCharger.connect(gw.port, stationId, password);
      expect((await v16.call('Authorize', { idTag: 'DEMOTAG001' }))[2]).toEqual({ idTagInfo: { status: 'Accepted' } });
      v16.close();
    });
    it('answers CALLERROR InternalError when Control is down', async () => {
      const ownDb = await createTestDatabase();
      const ownControl = await startControl(ownDb.pool);
      const ownGw = await startGateway(ownControl.url);
      const { password } = await operator(ownControl.url).createStation('V201-DOWN');
      const c = await TestCharger.connect(ownGw.port, 'V201-DOWN', password, V201);
      await ownControl.app.close();
      const reply = await c.call('Authorize', { idToken: { idToken: 'ANY', type: 'ISO14443' } }, 'a1');
      expect(reply.slice(0, 3)).toEqual([4, 'a1', 'InternalError']);
      c.close();
      await ownGw.server.stop();
      await ownDb.drop();
    });
    it('never writes a raw token to any log line', async () => {
      const all = logs.join('');
      expect(all.length).toBeGreaterThan(0);
      for (const raw of RAW_TAGS) {
        expect(all).not.toContain(raw);
        expect(all).not.toContain(raw.toLowerCase());
      }
    });
  });
});
