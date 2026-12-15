import { randomUUID } from 'node:crypto';
import type { IncidentListViewType, IncidentView, ReconcileResultView } from '@csms/contracts';
import { startTestMetrics } from '@csms/observability/testing';
import { HttpControlClient as CoordinatorControlClient, ReconcileRunner } from '@csms/comm-recon-coordinator';
import { createLogger } from '@csms/observability';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestCharger } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { SQS_ENDPOINT, createTestQueue, type TestQueue } from '../support/sqs.js';
import { BOOT_PAYLOAD, INTERNAL_TOKEN, OPERATOR_TOKEN, operator, sqsPublisher, startControl, startGateway, startProcessor } from '../support/stack.js';

// Phase 6 tasks 6 to 8 (ADR 0010 D8 to D9): incidents persist, detectors open and resolve them, reconciliation only detects, and
// operators can list, acknowledge and resolve them. Control, the Gateway, the Event Processor, PostgreSQL and ElasticMQ are real.
// The default thresholds (offline 15 min, stale session 6 h, sequence gap grace 10 min, unknown reservation 15 min) are used; a
// test moves the evidence into the past with SQL instead of waiting.

const TAG = 'P6INCIDENTTAG1';
const BOOT_201 = { reason: 'PowerUp', chargingStation: { vendorName: 'ACME', model: 'Z2' } };
const WAIT = { timeout: 15_000, interval: 50 };
const HOURS = (h: number) => `now() - interval '${h} hours'`;

describe('Phase 6: operational incidents (ADR 0010)', () => {
  const metrics = startTestMetrics();
  let db: TestDatabase;
  let queue: TestQueue;
  let control: Awaited<ReturnType<typeof startControl>>;
  let gw: Awaited<ReturnType<typeof startGateway>>;
  let processor: ReturnType<typeof startProcessor>;
  let op: ReturnType<typeof operator>;
  let n = 0;

  beforeAll(async () => {
    db = await createTestDatabase();
    queue = await createTestQueue({ maxReceiveCount: 2 });
    control = await startControl(db.pool);
    gw = await startGateway(control.url, {}, { publisher: sqsPublisher(SQS_ENDPOINT, queue.url) });
    processor = startProcessor(SQS_ENDPOINT, queue.url, control.url);
    op = operator(control.url);
    const d = (await (await op.call('POST', '/api/v1/drivers', { displayName: 'Phase 6 incidents' })).json()) as { id: string };
    expect((await op.call('POST', `/api/v1/drivers/${d.id}/tags`, { idTag: TAG })).status).toBe(201);
  });
  afterAll(async () => {
    await processor.stop();
    await gw.server.stop();
    await control.app.close();
    await queue.drop();
    await db.drop();
    await metrics.stop();
  });
  beforeEach(async () => metrics.reset());

  // ----- helpers -----
  const internal = (method: string, path: string, body?: unknown) =>
    fetch(control.url + path, {
      method,
      headers: { authorization: `Bearer ${INTERNAL_TOKEN}`, ...(body !== undefined && { 'content-type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  const reconcile = async (): Promise<ReconcileResultView> => {
    const res = await internal('POST', '/internal/operations/reconcile');
    expect(res.status).toBe(200);
    return (await res.json()) as ReconcileResultView;
  };
  const incidents = async (query = ''): Promise<IncidentView[]> =>
    ((await (await op.call('GET', `/api/v1/incidents${query}`)).json()) as IncidentListViewType).items;
  const incidentOf = async (type: string, subject: string): Promise<IncidentView | undefined> =>
    (await incidents(`?type=${type}&limit=200`)).find((i) => i.subject === subject);
  async function newStation(o: { lastSeenHoursAgo?: number } = {}) {
    const stationId = `P6I-${++n}-${randomUUID().slice(0, 4)}`;
    const { password } = await op.createStation(stationId);
    if (o.lastSeenHoursAgo !== undefined) await db.pool.query(`UPDATE station.station SET last_seen_at = ${HOURS(o.lastSeenHoursAgo)} WHERE station_id = $1`, [stationId]);
    return { stationId, password };
  }
  async function connected(protocol: 'ocpp1.6' | 'ocpp2.0.1' = 'ocpp1.6') {
    const s = await newStation();
    const c = await TestCharger.connect(gw.port, s.stationId, s.password, { protocols: [protocol] });
    expect((await c.call('BootNotification', protocol === 'ocpp1.6' ? BOOT_PAYLOAD : BOOT_201))[2]).toMatchObject({ status: 'Accepted' });
    return { ...s, c };
  }
  const drained = () => vi.waitFor(async () => expect(await queue.depth()).toEqual({ visible: 0, inFlight: 0 }), WAIT);

  describe('migration 0016 and the repository', () => {
    it('allows one unresolved incident per type and subject, and a new one once it is resolved', async () => {
      const insert = (state: string, extra = '') =>
        db.pool.query(
          `INSERT INTO operation.incident (type, severity, subject, summary, state, detected_at, last_seen_at ${extra ? ', resolved_at, resolved_by' : ''})
           VALUES ('StationOffline', 'warning', 'UNIQ-1', 's', $1, now(), now() ${extra ? ', now(), \'x\'' : ''})`,
          [state],
        );
      await insert('Open');
      await expect(insert('Open')).rejects.toThrow(/incident_unresolved_subject/);
      await expect(insert('Acknowledged')).rejects.toThrow(/incident_unresolved_subject/);
      await db.pool.query(`UPDATE operation.incident SET state = 'Resolved', resolved_at = now(), resolved_by = 'x' WHERE subject = 'UNIQ-1'`);
      await insert('Open');
      await insert('Resolved', 'resolved');
      const { rows } = await db.pool.query(`SELECT state FROM operation.incident WHERE subject = 'UNIQ-1' ORDER BY state`);
      expect(rows.map((r) => r.state)).toEqual(['Open', 'Resolved', 'Resolved']);
    });

    it('rejects a type, a severity, a state and a resolved row without who resolved it', async () => {
      const bad = (sql: string) => expect(db.pool.query(sql)).rejects.toThrow(/violates check constraint/);
      await bad(`INSERT INTO operation.incident (type, severity, subject, summary, detected_at, last_seen_at) VALUES ('Nope', 'warning', 's', 's', now(), now())`);
      await bad(`INSERT INTO operation.incident (type, severity, subject, summary, detected_at, last_seen_at) VALUES ('StationOffline', 'fatal', 's', 's', now(), now())`);
      await bad(`INSERT INTO operation.incident (type, severity, subject, summary, state, detected_at, last_seen_at) VALUES ('StationOffline', 'warning', 's', 's', 'Resolved', now(), now())`);
    });

    it('many concurrent detections of one condition leave one incident', async () => {
      const s = await newStation({ lastSeenHoursAgo: 2 });
      await Promise.all([reconcile(), reconcile(), reconcile(), reconcile()]);
      const mine = (await incidents('?type=StationOffline&limit=200')).filter((i) => i.subject === s.stationId);
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ state: 'Open', severity: 'warning', stationId: s.stationId });
    });
  });

  describe('detectors', () => {
    it('StationOffline: opens when a station was last seen over 15 min ago, resolves itself when it is seen again', async () => {
      const s = await newStation({ lastSeenHoursAgo: 2 });
      const fresh = await newStation(); // never connected: registered, not an outage
      const first = await reconcile();
      expect(first.StationOffline!.opened).toBeGreaterThanOrEqual(1);
      const i = (await incidentOf('StationOffline', s.stationId))!;
      expect(i).toMatchObject({ state: 'Open', summary: expect.stringContaining('not been seen') });
      expect(i.details['lastSeenAt']).toEqual(expect.any(String));
      expect(await incidentOf('StationOffline', fresh.stationId)).toBeUndefined();

      await db.pool.query(`UPDATE station.station SET last_seen_at = now() WHERE station_id = $1`, [s.stationId]);
      const second = await reconcile();
      expect(second.StationOffline!.resolved).toBeGreaterThanOrEqual(1);
      expect(await incidentOf('StationOffline', s.stationId)).toMatchObject({ state: 'Resolved', resolvedBy: 'system', resolution: 'condition cleared' });
    });

    it('StationOffline: a station that went offline again after an operator resolved the first outage opens a new incident', async () => {
      const s = await newStation({ lastSeenHoursAgo: 3 });
      await reconcile();
      const first = (await incidentOf('StationOffline', s.stationId))!;
      expect((await op.call('POST', `/api/v1/incidents/${first.id}/resolve`, { reason: 'power was cut', actor: 'anna' })).status).toBe(200);
      await reconcile();
      const all = (await incidents('?type=StationOffline&limit=200')).filter((i) => i.subject === s.stationId);
      expect(all.map((i) => i.state).sort()).toEqual(['Open', 'Resolved']);
    });

    it('StationFaulted (1.6): a Faulted status or an error code other than NoError opens an incident; NoError resolves it', async () => {
      const { stationId, c } = await connected();
      await c.call('StatusNotification', { connectorId: 1, errorCode: 'GroundFailure', status: 'Faulted', timestamp: '2026-12-14T10:00:00Z' });
      await c.call('StatusNotification', { connectorId: 2, errorCode: 'HighTemperature', status: 'Available', timestamp: '2026-12-14T10:00:00Z' });
      await c.call('StatusNotification', { connectorId: 3, errorCode: 'NoError', status: 'Available', timestamp: '2026-12-14T10:00:00Z' });
      await drained();
      await reconcile();
      const mine = (await incidents('?type=StationFaulted&limit=200')).filter((i) => i.stationId === stationId);
      expect(mine.map((i) => i.subject).sort()).toEqual([`${stationId}/connector/1`, `${stationId}/connector/2`]);
      expect(mine.find((i) => i.subject.endsWith('/1'))?.details).toMatchObject({ ocppVersion: '1.6', connectorId: 1, status: 'Faulted', errorCode: 'GroundFailure' });

      await c.call('StatusNotification', { connectorId: 1, errorCode: 'NoError', status: 'Available', timestamp: '2026-12-14T10:05:00Z' });
      await vi.waitFor(async () =>
        expect((await db.pool.query(`SELECT error_code FROM station.connector WHERE station_id = $1 AND connector_id = 1`, [stationId])).rows[0]).toEqual({ error_code: 'NoError' }), WAIT);
      await reconcile();
      expect(await incidentOf('StationFaulted', `${stationId}/connector/1`)).toMatchObject({ state: 'Resolved', resolvedBy: 'system' });
      expect(await incidentOf('StationFaulted', `${stationId}/connector/2`)).toMatchObject({ state: 'Open' });
      c.close();
    });

    it('StationFaulted (2.0.1): connector status Faulted only; the incident carries no error detail', async () => {
      const { stationId, c } = await connected('ocpp2.0.1');
      await c.call('StatusNotification', { timestamp: '2026-12-14T10:00:00Z', connectorStatus: 'Faulted', evseId: 1, connectorId: 1 });
      await drained();
      await reconcile();
      const i = await incidentOf('StationFaulted', `${stationId}/evse/1/1`);
      expect(i).toMatchObject({ state: 'Open', details: { ocppVersion: '2.0.1', evseId: 1, connectorId: 1, status: 'Faulted' } });
      expect(Object.keys(i!.details)).not.toContain('errorCode');
      c.close();
    });

    it('SessionStale: an active session with no event for over 6 h opens an incident and is left active', async () => {
      const { stationId, c } = await connected();
      const start = await c.call('StartTransaction', { connectorId: 1, idTag: TAG, meterStart: 100, timestamp: new Date().toISOString() });
      expect((start[2] as { idTagInfo: { status: string } }).idTagInfo.status).toBe('Accepted');
      await db.pool.query(`UPDATE session.charging_session SET started_at = ${HOURS(8)}, updated_at = ${HOURS(8)} WHERE station_id = $1`, [stationId]);
      const before = await sessionRows(stationId);
      await reconcile();
      const row = (await db.pool.query<{ id: string }>(`SELECT id FROM session.charging_session WHERE station_id = $1`, [stationId])).rows[0]!;
      expect(await incidentOf('SessionStale', row.id)).toMatchObject({ state: 'Open', stationId, details: { sessionId: row.id, ocppVersion: '1.6' } });
      expect(await sessionRows(stationId)).toEqual(before); // detect only
      c.close();
    });

    it('SessionStale: a session that is still sending meter values is not stale', async () => {
      const { stationId, c } = await connected();
      await c.call('StartTransaction', { connectorId: 1, idTag: TAG, meterStart: 100, timestamp: new Date(Date.now() - 8 * 3_600_000).toISOString() });
      await db.pool.query(`UPDATE session.charging_session SET started_at = ${HOURS(8)}, updated_at = ${HOURS(8)} WHERE station_id = $1`, [stationId]);
      const row = (await db.pool.query<{ id: string }>(`SELECT id FROM session.charging_session WHERE station_id = $1`, [stationId])).rows[0]!;
      await db.pool.query(
        `INSERT INTO session.meter_value (session_id, sampled_at, measurand, value, fingerprint) VALUES ($1, now(), 'Energy.Active.Import.Register', '200', 'fp-fresh')`,
        [row.id],
      );
      await reconcile();
      expect(await incidentOf('SessionStale', row.id)).toBeUndefined();
      c.close();
    });

    it('SessionIncomplete: an Ended behind a missing seqNo, past the grace period; filling the gap resolves it', async () => {
      const { stationId, c } = await connected('ocpp2.0.1');
      const tx = `tx-inc-${randomUUID().slice(0, 6)}`;
      const base = { transactionInfo: { transactionId: tx, chargingState: 'Charging' }, evse: { id: 1, connectorId: 1 } };
      await c.call('TransactionEvent', { ...base, eventType: 'Started', seqNo: 0, timestamp: '2026-12-14T10:00:00Z', triggerReason: 'Authorized', idToken: { idToken: TAG, type: 'ISO14443' } });
      await c.call('TransactionEvent', { ...base, eventType: 'Ended', seqNo: 2, timestamp: '2026-12-14T10:05:00Z', triggerReason: 'EVCommunicationLost', transactionInfo: { transactionId: tx, stoppedReason: 'EVDisconnected' } });
      await vi.waitFor(async () => expect((await db.pool.query(`SELECT ended_seq_no FROM session.transaction_stream WHERE station_id = $1`, [stationId])).rows[0]).toEqual({ ended_seq_no: 2 }), WAIT);
      await drained();

      // Inside the grace period: nothing yet. The gap may still fill.
      await reconcile();
      expect(await incidentOf('SessionIncomplete', `${stationId}/${tx}`)).toBeUndefined();

      await db.pool.query(`UPDATE session.transaction_event SET received_at = now() - interval '20 minutes' WHERE station_id = $1 AND transaction_id = $2 AND seq_no = 2`, [stationId, tx]);
      const before = await sessionRows(stationId);
      await reconcile();
      const i = (await incidentOf('SessionIncomplete', `${stationId}/${tx}`))!;
      expect(i).toMatchObject({ state: 'Open', severity: 'critical', details: { transactionId: tx, nextSeqNo: 1, endedSeqNo: 2 } });
      expect(await sessionRows(stationId)).toEqual(before); // detect only: the session is not closed or inferred

      await c.call('TransactionEvent', { ...base, eventType: 'Updated', seqNo: 1, timestamp: '2026-12-14T10:03:00Z', triggerReason: 'MeterValuePeriodic' });
      await drained();
      await reconcile();
      expect(await incidentOf('SessionIncomplete', `${stationId}/${tx}`)).toMatchObject({ state: 'Resolved', resolvedBy: 'system' });
      c.close();
    });

    it('CommandIndeterminate: opens for an Indeterminate command, and an operator resolution is final for that command', async () => {
      const { stationId, c } = await connected();
      const res = await fetch(`${control.url}/api/v1/stations/${stationId}/commands/remote-start`, {
        method: 'POST',
        headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
        body: JSON.stringify({ idTag: TAG, connectorId: 1 }),
      });
      const commandId = ((await res.json()) as { id: string }).id;
      await db.pool.query(`UPDATE operation.remote_command SET state = 'Indeterminate' WHERE id = $1`, [commandId]);
      await reconcile();
      const i = (await incidentOf('CommandIndeterminate', commandId))!;
      expect(i).toMatchObject({ state: 'Open', stationId, details: { commandId, commandType: 'RemoteStart' } });
      expect(JSON.stringify(i)).not.toContain(TAG);

      expect((await op.call('POST', `/api/v1/incidents/${i.id}/resolve`, { reason: 'asked the driver: it did not start', actor: 'anna' })).status).toBe(200);
      await reconcile();
      await reconcile();
      const all = (await incidents('?type=CommandIndeterminate&limit=200')).filter((x) => x.subject === commandId);
      expect(all).toHaveLength(1); // not reopened while the command stays Indeterminate
      expect(all[0]).toMatchObject({ state: 'Resolved', resolvedBy: 'anna' });
      c.close();
    });

    it('ReservationUnknown: a reservation whose charger status stayed Unknown for over 15 min', async () => {
      const { stationId, c } = await connected();
      const driver = (await db.pool.query<{ id: string; group_token: string }>(`INSERT INTO access.driver (display_name) VALUES ('RU') RETURNING id, group_token`)).rows[0]!;
      const rsv = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO operation.reservation (request_idempotency_key, station_id, driver_id, driver_group_token, lifecycle, enforcement, expires_at, availability_basis, updated_at)
           VALUES ($1, $2, $3, $4, 'Active', 'Unknown', now() + interval '1 hour', 'live', now() - interval '1 hour') RETURNING id`,
          [randomUUID(), stationId, driver.id, driver.group_token],
        )
      ).rows[0]!;
      await reconcile();
      const i = (await incidentOf('ReservationUnknown', rsv.id))!;
      expect(i).toMatchObject({ state: 'Open', stationId, details: { reservationId: rsv.id, lifecycle: 'Active' } });
      expect(JSON.stringify(i)).not.toContain(driver.group_token);
      await db.pool.query(`UPDATE operation.reservation SET enforcement = 'Confirmed', updated_at = now() WHERE id = $1`, [rsv.id]);
      await reconcile();
      expect(await incidentOf('ReservationUnknown', rsv.id)).toMatchObject({ state: 'Resolved', resolvedBy: 'system' });
      c.close();
    });

    it('InboxConflict: a reused idempotency key with another payload is answered 422 and recorded; only an operator resolves it', async () => {
      const { stationId } = await newStation();
      const connectionId = randomUUID();
      const envelope = (status: string) => ({
        schemaVersion: 1,
        idempotencyKey: `1.6:${stationId}:${connectionId}:m-conflict:StatusNotification`,
        stationId,
        ocppVersion: '1.6',
        connectionId,
        ocppMessageId: 'm-conflict',
        receivedAt: new Date().toISOString(),
        eventType: 'StatusNotification',
        payload: { connectorId: 1, errorCode: 'NoError', status, timestamp: '2026-12-14T10:00:00Z' },
      });
      expect((await internal('POST', '/internal/ocpp/events', envelope('Available'))).status).toBe(200);
      expect((await internal('POST', '/internal/ocpp/events', envelope('Charging'))).status).toBe(422);
      expect((await internal('POST', '/internal/ocpp/events', envelope('Charging'))).status).toBe(422); // the queue delivers it again
      const key = envelope('x').idempotencyKey;
      await vi.waitFor(async () => expect(await incidentOf('InboxConflict', key)).toBeDefined(), WAIT);
      const i = (await incidentOf('InboxConflict', key))!;
      expect(i).toMatchObject({ state: 'Open', severity: 'critical', stationId, details: { eventType: 'StatusNotification' } });
      expect((await incidents('?type=InboxConflict&limit=200')).filter((x) => x.subject === key)).toHaveLength(1);

      await reconcile(); // no detector resolves it
      expect((await incidentOf('InboxConflict', key))?.state).toBe('Open');
      expect((await op.call('POST', `/api/v1/incidents/${i.id}/resolve`, { reason: 'duplicate from a firmware bug, ignored' })).status).toBe(200);
    });

    it('counts incidents opened and resolved, and the summary reports the open ones for the Coordinator gauge', async () => {
      const s = await newStation({ lastSeenHoursAgo: 5 });
      await reconcile();
      expect(await metrics.total('csms.incidents.opened', { type: 'StationOffline', severity: 'warning' })).toBeGreaterThanOrEqual(1);
      const summary = (await (await internal('GET', '/internal/operations/summary')).json()) as { incidentsOpen: Array<{ type: string; severity: string; count: number }> };
      expect(summary.incidentsOpen.find((x) => x.type === 'StationOffline' && x.severity === 'warning')?.count).toBeGreaterThanOrEqual(1);
      await db.pool.query(`UPDATE station.station SET last_seen_at = now() WHERE station_id = $1`, [s.stationId]);
      await reconcile();
      expect(await metrics.total('csms.incidents.resolved', { type: 'StationOffline', outcome: 'system' })).toBeGreaterThanOrEqual(1);
    });
  });

  describe('reconciliation only detects (ADR 0010 D9)', () => {
    it('changes no session, command, reservation, station or meter row, whatever it finds', async () => {
      // Make every detector find something.
      const stale = await connected();
      await stale.c.call('StartTransaction', { connectorId: 1, idTag: TAG, meterStart: 5, timestamp: new Date().toISOString() });
      await db.pool.query(`UPDATE session.charging_session SET started_at = ${HOURS(9)}, updated_at = ${HOURS(9)} WHERE station_id = $1`, [stale.stationId]);
      await newStation({ lastSeenHoursAgo: 4 });
      const snapshot = async () =>
        JSON.stringify(
          await Promise.all(
            [
              'SELECT * FROM session.charging_session ORDER BY id',
              'SELECT * FROM session.transaction_stream ORDER BY station_id, transaction_id',
              'SELECT * FROM session.transaction_event ORDER BY station_id, transaction_id, seq_no',
              'SELECT * FROM session.meter_value ORDER BY id',
              'SELECT * FROM operation.remote_command ORDER BY id',
              'SELECT * FROM operation.reservation ORDER BY id',
              'SELECT * FROM station.station ORDER BY station_id',
              'SELECT * FROM station.connector ORDER BY station_id, connector_id',
            ].map(async (sql) => (await db.pool.query(sql)).rows),
          ),
        );
      const before = await snapshot();
      const r = await reconcile();
      expect(Object.values(r).reduce((x, t) => x + t.detected, 0)).toBeGreaterThan(0);
      await reconcile();
      expect(await snapshot()).toBe(before);
      stale.c.close();
    });
  });

  describe('the Coordinator loop', () => {
    it('opens an incident when a station goes quiet and resolves it when the station is back, with no manual call', async () => {
      const s = await newStation();
      const runner = new ReconcileRunner(new CoordinatorControlClient(control.url, INTERNAL_TOKEN, 3_000), createLogger('test', 'silent'), 50);
      runner.start();
      try {
        await db.pool.query(`UPDATE station.station SET last_seen_at = ${HOURS(3)} WHERE station_id = $1`, [s.stationId]);
        await vi.waitFor(async () => expect((await incidentOf('StationOffline', s.stationId))?.state).toBe('Open'), WAIT);
        await db.pool.query(`UPDATE station.station SET last_seen_at = now() WHERE station_id = $1`, [s.stationId]);
        await vi.waitFor(async () => expect((await incidentOf('StationOffline', s.stationId))?.state).toBe('Resolved'), WAIT);
      } finally {
        await runner.stop();
      }
    });
  });

  describe('operator API (task 8)', () => {
    async function oneIncident() {
      const s = await newStation({ lastSeenHoursAgo: 6 });
      await reconcile();
      return (await incidentOf('StationOffline', s.stationId))!;
    }

    it('requires the operator token', async () => {
      expect((await fetch(`${control.url}/api/v1/incidents`)).status).toBe(401);
      expect((await fetch(`${control.url}/api/v1/incidents`, { headers: { authorization: `Bearer ${INTERNAL_TOKEN}` } })).status).toBe(401);
    });

    it('lists newest first, filters, and pages with an opaque cursor', async () => {
      for (let k = 0; k < 3; k++) await oneIncident();
      const page1 = (await (await op.call('GET', '/api/v1/incidents?limit=2')).json()) as IncidentListViewType;
      expect(page1.items).toHaveLength(2);
      expect(page1.nextBefore).toEqual(expect.any(String));
      const page2 = (await (await op.call('GET', `/api/v1/incidents?limit=2&before=${page1.nextBefore}`)).json()) as IncidentListViewType;
      const ids = new Set([...page1.items, ...page2.items].map((i) => i.id));
      expect(ids.size).toBe(page1.items.length + page2.items.length); // no overlap
      const stamps = [...page1.items, ...page2.items].map((i) => `${i.detectedAt}|${i.id}`);
      expect(stamps).toEqual([...stamps].sort().reverse());

      const only = await incidents('?state=Open&type=StationOffline&severity=warning&limit=200');
      expect(only.every((i) => i.state === 'Open' && i.type === 'StationOffline' && i.severity === 'warning')).toBe(true);
      expect(await incidents('?severity=critical&type=StationOffline')).toEqual([]);
      const station = only[0]!.stationId!;
      expect((await incidents(`?stationId=${station}`)).every((i) => i.stationId === station)).toBe(true);
    });

    it.each([['limit=0'], ['limit=500'], ['state=Closed'], ['type=Nope'], ['severity=low'], ['before=garbage'], ['stationId=bad id!']])('rejects the query %s with 400', async (q) => {
      expect((await op.call('GET', `/api/v1/incidents?${q}`)).status).toBe(400);
    });

    it('gets one incident, 404 for an unknown id, 400 for a malformed one', async () => {
      const i = await oneIncident();
      expect(await (await op.call('GET', `/api/v1/incidents/${i.id}`)).json()).toEqual(i);
      expect((await op.call('GET', `/api/v1/incidents/${randomUUID()}`)).status).toBe(404);
      expect((await op.call('GET', '/api/v1/incidents/not-a-uuid')).status).toBe(400);
    });

    it('acknowledge records the actor (default "operator"), is idempotent, and the incident is still Acknowledged after the next detector run', async () => {
      const i = await oneIncident();
      const a = await op.call('POST', `/api/v1/incidents/${i.id}/acknowledge`, { actor: 'anna@example.test' });
      expect(a.status).toBe(200);
      expect(await a.json()).toMatchObject({ state: 'Acknowledged', acknowledgedBy: 'anna@example.test' });
      const again = await op.call('POST', `/api/v1/incidents/${i.id}/acknowledge`, {});
      expect(again.status).toBe(200);
      expect(await again.json()).toMatchObject({ state: 'Acknowledged', acknowledgedBy: 'anna@example.test' });
      await reconcile();
      expect((await incidentOf('StationOffline', i.subject))?.state).toBe('Acknowledged');

      const j = await oneIncident();
      expect(await (await op.call('POST', `/api/v1/incidents/${j.id}/acknowledge`)).json()).toMatchObject({ acknowledgedBy: 'operator' });
    });

    it('resolve needs a reason, records who and why, and is idempotent', async () => {
      const i = await oneIncident();
      expect((await op.call('POST', `/api/v1/incidents/${i.id}/resolve`, {})).status).toBe(400);
      expect((await op.call('POST', `/api/v1/incidents/${i.id}/resolve`, { reason: '   ' })).status).toBe(400);
      expect((await op.call('POST', `/api/v1/incidents/${i.id}/resolve`, { reason: 'x'.repeat(501) })).status).toBe(400);
      expect((await op.call('POST', `/api/v1/incidents/${i.id}/resolve`, { reason: 'ok', actor: 'bad actor' })).status).toBe(400);
      expect((await op.call('POST', `/api/v1/incidents/${i.id}/resolve`, { reason: 'ok', unexpected: 1 })).status).toBe(400);
      const r = await op.call('POST', `/api/v1/incidents/${i.id}/resolve`, { reason: 'replaced the modem', actor: 'anna' });
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ state: 'Resolved', resolvedBy: 'anna', resolution: 'replaced the modem' });
      const second = await op.call('POST', `/api/v1/incidents/${i.id}/resolve`, { reason: 'something else', actor: 'bob' });
      expect(second.status).toBe(200);
      expect(await second.json()).toMatchObject({ resolvedBy: 'anna', resolution: 'replaced the modem' });
    });

    it('a resolved incident, also one a detector resolved, cannot be acknowledged: 409 incident_resolved', async () => {
      const s = await newStation({ lastSeenHoursAgo: 7 });
      await reconcile();
      const i = (await incidentOf('StationOffline', s.stationId))!;
      await db.pool.query(`UPDATE station.station SET last_seen_at = now() WHERE station_id = $1`, [s.stationId]);
      await reconcile();
      expect((await incidentOf('StationOffline', s.stationId))?.resolvedBy).toBe('system');
      const res = await op.call('POST', `/api/v1/incidents/${i.id}/acknowledge`, {});
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: { code: 'incident_resolved' } });
    });

    it('two operators acting at once end in one consistent state', async () => {
      const i = await oneIncident();
      const results = await Promise.all([
        op.call('POST', `/api/v1/incidents/${i.id}/acknowledge`, { actor: 'anna' }),
        op.call('POST', `/api/v1/incidents/${i.id}/resolve`, { actor: 'bob', reason: 'done' }),
        op.call('POST', `/api/v1/incidents/${i.id}/acknowledge`, { actor: 'carl' }),
      ]);
      for (const r of results) expect([200, 409]).toContain(r.status);
      const final = (await (await op.call('GET', `/api/v1/incidents/${i.id}`)).json()) as IncidentView;
      expect(final.state).toBe('Resolved');
      expect(final.resolvedBy).toBe('bob');
    });
  });

  async function sessionRows(stationId: string): Promise<string> {
    const { rows } = await db.pool.query(`SELECT * FROM session.charging_session WHERE station_id = $1 ORDER BY id`, [stationId]);
    return JSON.stringify(rows);
  }
});
