import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import type { InboundEventEnvelope, ReservationView, SessionView } from '@csms/contracts';
import type { InboundPublisher } from '@csms/messaging';
import { createLogger } from '@csms/observability';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestCharger } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { REDIS_URL, connectTestRedis, type TestRedis } from '../support/redis.js';
import { SQS_ENDPOINT, createTestQueue, type TestQueue } from '../support/sqs.js';
import { BOOT_PAYLOAD, OPERATOR_TOKEN, operator, sqsPublisher, startControl, startCoordinator, startGateway, startProcessor, type StartedCoordinator } from '../support/stack.js';

// Phase 5 gate (ADR 0009, architecture section 12) told once per OCPP version as one story, everything real in-process:
// Control and PostgreSQL, the outbox, the Coordinator with its sweep, Redis, a gateway that probes reservation capability,
// the Event Processor, and a simulated charger.
//   1. The station is offline; an operator reserves it for a driver on its last known facts: Pending, nothing sent.
//   2. Reconnect: probe first, then exactly one station-level ReserveNow. The charger, not the CSMS, confirms.
//   3. The driver's real RFID gets the group token, and the session that starts consumes the reservation.
//   4. A second reservation is cancelled by the operator: exactly one CancelReservation, released on Accepted.
//   5. A third gets no answer: Unknown, never resent; it is released at its original expiry by the Coordinator's sweep.
//   6. Capacity: a station with every slot reserved refuses another driver.
//   7. No group token in the outbox, the job bodies, the inbound envelopes or the logs; both dead-letter queues are empty.
// Parity exceptions (rule E1): gateway CALL response timeout 500 ms and probe timeout 400 ms (production 30 s and 10 s), lease
// renew 100 ms, Coordinator outbox poll 100 ms and sweep 200 ms; documented on startGateway, startCoordinator and startProcessor.
const WAIT = { timeout: 15_000, interval: 50 };
const QUIET_MS = 400;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const BOOT_201 = { reason: 'PowerUp', chargingStation: { vendorName: 'ACME', model: 'Z2' } };
const OK_16 = { configurationKey: [{ key: 'SupportedFeatureProfiles', readonly: true, value: 'Core,Reservation' }, { key: 'ReserveConnectorZeroSupported', readonly: true, value: 'true' }] };
const OK_201 = {
  getVariableResult: ['Available', 'Enabled', 'NonEvseSpecific'].map((name) => ({ attributeStatus: 'Accepted', component: { name: 'ReservationCtrlr' }, variable: { name }, attributeValue: 'true' })),
};

interface Proto {
  label: string;
  protocol: 'ocpp1.6' | 'ocpp2.0.1';
  boot: unknown;
  probeAction: string;
  probeOk: unknown;
  /** Reports two charging slots (1.6 connectors; 2.0.1 EVSEs, one with two connectors). */
  inventory(c: TestCharger): Promise<void>;
  wireIdOf(payload: unknown): number;
  /** The reservation part of a ReserveNow, without the wire id and expiry. */
  reserveShape(token: string): Record<string, unknown>;
  authorizeAnswer(token: string | null): unknown;
  authorize(c: TestCharger, idTag: string): Promise<unknown>;
  /** Starts a session; `reservationId` is what the station reports. */
  start(c: TestCharger, idTag: string, reservationId: number): Promise<unknown>;
}
const PROTOS: Proto[] = [
  {
    label: '1.6', protocol: 'ocpp1.6', boot: BOOT_PAYLOAD, probeAction: 'GetConfiguration', probeOk: OK_16,
    async inventory(c) {
      for (const connectorId of [1, 2]) await c.call('StatusNotification', { connectorId, errorCode: 'NoError', status: 'Available', timestamp: new Date().toISOString() });
    },
    wireIdOf: (p) => (p as { reservationId: number }).reservationId,
    reserveShape: (token) => ({ connectorId: 0, idTag: token, parentIdTag: token }),
    authorizeAnswer: (token) => ({ idTagInfo: { status: 'Accepted', ...(token && { parentIdTag: token }) } }),
    authorize: async (c, idTag) => (await c.call('Authorize', { idTag }))[2],
    start: async (c, idTag, reservationId) =>
      (await c.call('StartTransaction', { connectorId: 1, idTag, meterStart: 0, reservationId, timestamp: new Date().toISOString() }))[2],
  },
  {
    label: '2.0.1', protocol: 'ocpp2.0.1', boot: BOOT_201, probeAction: 'GetVariables', probeOk: OK_201,
    async inventory(c) {
      for (const [evseId, connectorId] of [[1, 1], [1, 2], [2, 1]] as const) {
        await c.call('StatusNotification', { timestamp: new Date().toISOString(), connectorStatus: 'Available', evseId, connectorId });
      }
    },
    wireIdOf: (p) => (p as { id: number }).id,
    reserveShape: (token) => ({ idToken: { idToken: token, type: 'Central' }, groupIdToken: { idToken: token, type: 'Central' } }),
    authorizeAnswer: (token) => ({ idTokenInfo: { status: 'Accepted', ...(token && { groupIdToken: { idToken: token, type: 'Central' } }) } }),
    authorize: async (c, idTag) => (await c.call('Authorize', { idToken: { idToken: idTag, type: 'ISO14443' } }))[2],
    start: async (c, idTag, reservationId) =>
      (await c.call('TransactionEvent', {
        eventType: 'Started', seqNo: 0, timestamp: new Date().toISOString(), triggerReason: 'Authorized', reservationId,
        transactionInfo: { transactionId: `p5a-${randomUUID().slice(0, 8)}`, chargingState: 'Charging' }, evse: { id: 1, connectorId: 1 },
        idToken: { idToken: idTag, type: 'ISO14443' },
      }))[2],
  },
];

describe('Phase 5 acceptance: station reservations, offline first, on both protocols (ADR 0009)', () => {
  let db: TestDatabase;
  let inbound: TestQueue;
  let work: TestQueue;
  let redis: TestRedis;
  let control: Awaited<ReturnType<typeof startControl>>;
  let processor: ReturnType<typeof startProcessor>;
  let gw: Awaited<ReturnType<typeof startGateway>>;
  let coord: StartedCoordinator;
  const published: string[] = [];
  const logLines: string[] = [];
  const chargers: TestCharger[] = [];
  const gatewayId = `p5a-${randomUUID().slice(0, 6)}`;
  let n = 0;
  const logger = createLogger('phase5-acceptance', 'debug', new Writable({ write: (c: Buffer, _e, cb) => void (logLines.push(c.toString()), cb()) }));
  const capturing = (inner: InboundPublisher): InboundPublisher => ({
    publish: async (env: InboundEventEnvelope) => {
      published.push(JSON.stringify(env));
      await inner.publish(env);
    },
  });

  beforeAll(async () => {
    db = await createTestDatabase();
    inbound = await createTestQueue();
    work = await createTestQueue({ config: 'command' });
    redis = await connectTestRedis();
    control = await startControl(db.pool, { logger, reservations: { enabled: true } });
    gw = await startGateway(
      control.url,
      { gatewayInstanceId: gatewayId, commandResponseTimeoutMs: 500, reservationProbeTimeoutMs: 400, leaseRenewMs: 100, leaseTtlMs: 5_000 },
      { logger, probe: true, publisher: capturing(sqsPublisher(SQS_ENDPOINT, inbound.url)), redis: { url: REDIS_URL, keyPrefix: redis.prefix } },
    );
    processor = startProcessor(SQS_ENDPOINT, inbound.url, control.url);
    coord = await startCoordinator({
      databaseUrl: db.url, controlBaseUrl: control.url, commandQueueUrl: work.url, sqsEndpoint: SQS_ENDPOINT,
      redisUrl: REDIS_URL, redisKeyPrefix: redis.prefix, logger,
    });
  });
  afterAll(async () => {
    for (const c of chargers) c.close();
    await coord?.stop();
    await processor?.stop();
    await gw?.server.stop();
    await control?.app.close();
    await work?.drop();
    await inbound?.drop();
    await redis?.drop();
    await db?.drop();
  });

  const op = () => operator(control.url);
  const leaseOwner = (stationId: string) => redis.client.hget(`${redis.prefix}csms:lease:{${stationId}}`, 'gatewayInstanceId');
  const reserve = (stationId: string, driverId: string, expiresAt = new Date(Date.now() + 3_600_000).toISOString()) =>
    fetch(`${control.url}/api/v1/stations/${stationId}/reservations`, {
      method: 'POST',
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ driverId, expiresAt }),
    });
  const reservation = async (id: string) => (await (await op().call('GET', `/api/v1/reservations/${id}`)).json()) as ReservationView;
  const calls = (action: string) => chargers.flatMap((c) => c.history.filter((f) => f[0] === 2 && f[2] === action));

  describe.each(PROTOS)('OCPP $label', (proto) => {
    let stationId: string;
    let password: string;
    let c: TestCharger;
    const drivers: Array<{ id: string; token: string; idTag: string }> = [];
    const ids: Record<'consumed' | 'cancelled' | 'unknown', ReservationView | undefined> = { consumed: undefined, cancelled: undefined, unknown: undefined };

    async function connect(probeAnswer: unknown = proto.probeOk): Promise<TestCharger> {
      const ch = await TestCharger.connect(gw.port, stationId, password, { protocols: [proto.protocol] });
      chargers.push(ch);
      expect((await ch.call('BootNotification', proto.boot))[2]).toMatchObject({ status: 'Accepted' });
      const probe = await ch.next();
      expect(probe[2]).toBe(proto.probeAction);
      ch.respond(probe[1] as string, probeAnswer);
      return ch;
    }
    async function newDriver() {
      const d = (await (await op().call('POST', '/api/v1/drivers', { displayName: `P5A ${proto.label}` })).json()) as { id: string };
      const idTag = `RFID${randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
      expect((await op().call('POST', `/api/v1/drivers/${d.id}/tags`, { idTag })).status).toBe(201);
      const token = (await db.pool.query<{ group_token: string }>('SELECT group_token FROM access.driver WHERE id = $1', [d.id])).rows[0]!.group_token;
      const driver = { id: d.id, token, idTag };
      drivers.push(driver);
      return driver;
    }
    afterAll(() => c?.close());

    it('step 1: an offline station is reserved for a driver on its last known facts: Pending, and nothing is sent', async () => {
      stationId = `P5A-${proto.label.replace('.', '')}-${++n}-${randomUUID().slice(0, 4)}`;
      ({ password } = await op().createStation(stationId));
      c = await connect();
      await vi.waitFor(async () => expect(await leaseOwner(stationId)).toBe(gatewayId), WAIT);
      await proto.inventory(c);
      await vi.waitFor(async () => expect(((await (await op().call('GET', `/api/v1/stations/${stationId}/reservation-capacity`)).json()) as { capacity: { usable: number } }).capacity.usable).toBe(2), WAIT);
      c.close();
      await c.closed;
      await vi.waitFor(async () => expect(await leaseOwner(stationId)).toBeNull(), WAIT);
      // Wait until Control recorded the disconnect: the disconnect report sets last_seen_at, so backdating before it
      // arrives would be undone (it was the cause of a flaky 'live' here).
      await vi.waitFor(async () => expect((await db.pool.query('SELECT 1 FROM station.station WHERE station_id = $1 AND connected_connection_id IS NULL', [stationId])).rowCount).toBe(1), WAIT);
      await db.pool.query(`UPDATE station.station SET last_seen_at = now() - interval '1 hour' WHERE station_id = $1`, [stationId]);

      const d = await newDriver();
      const res = await reserve(stationId, d.id);
      expect(res.status).toBe(201);
      ids.consumed = (await res.json()) as ReservationView;
      expect(ids.consumed).toMatchObject({ lifecycle: 'Active', enforcement: 'Pending', availabilityBasis: 'last_known' });
      await sleep(QUIET_MS);
      expect(calls('ReserveNow').filter((f) => proto.wireIdOf(f[3]) === ids.consumed!.wireReservationId)).toEqual([]);
    });

    it('step 2: on reconnect the probe comes first, then exactly one station-level ReserveNow; Accepted confirms it', async () => {
      c = await connect();
      const frame = await c.next();
      expect(frame[2]).toBe('ReserveNow');
      const d = drivers[0]!;
      expect(frame[3]).toMatchObject({ ...proto.reserveShape(d.token) });
      expect(proto.wireIdOf(frame[3])).toBe(ids.consumed!.wireReservationId);
      if (proto.protocol === 'ocpp2.0.1') expect(frame[3]).not.toHaveProperty('evseId');
      expect((await reservation(ids.consumed!.id)).enforcement).toBe('Pending'); // not confirmed on the CSMS's say-so
      c.respond(frame[1] as string, { status: 'Accepted' });
      await vi.waitFor(async () => expect(await reservation(ids.consumed!.id)).toMatchObject({ lifecycle: 'Active', enforcement: 'Confirmed' }), WAIT);
      await sleep(QUIET_MS);
      expect(calls('ReserveNow').filter((f) => proto.wireIdOf(f[3]) === ids.consumed!.wireReservationId)).toHaveLength(1);
    });

    it('step 3: the driver\'s RFID gets the group token, and the session that starts consumes the reservation', async () => {
      const d = drivers[0]!;
      expect(await proto.authorize(c, d.idTag)).toEqual(proto.authorizeAnswer(d.token));
      const answer = await proto.start(c, d.idTag, ids.consumed!.wireReservationId);
      expect(JSON.stringify(answer)).toContain(d.token);
      const r = await reservation(ids.consumed!.id);
      expect(r).toMatchObject({ lifecycle: 'Consumed', enforcement: 'Confirmed' });
      const session = (await (await op().call('GET', `/api/v1/sessions/${r.consumedSessionId}`)).json()) as SessionView;
      expect(session).toMatchObject({ stationId, reservationId: r.id, authorizationStatus: 'Accepted' });
      // Consumed: the token is no longer handed out.
      expect(await proto.authorize(c, d.idTag)).toEqual(proto.authorizeAnswer(null));
    });

    it('step 4: an operator cancels a confirmed reservation: one CancelReservation, released once the charger accepts', async () => {
      const d = await newDriver();
      ids.cancelled = (await (await reserve(stationId, d.id)).json()) as ReservationView;
      const reserveFrame = await c.next();
      expect(reserveFrame[2]).toBe('ReserveNow');
      c.respond(reserveFrame[1] as string, { status: 'Accepted' });
      await vi.waitFor(async () => expect((await reservation(ids.cancelled!.id)).enforcement).toBe('Confirmed'), WAIT);

      const res = await op().call('POST', `/api/v1/reservations/${ids.cancelled.id}/cancel`);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ lifecycle: 'Cancelled', enforcement: 'CancelPending' });
      const cancelFrame = await c.next();
      expect(cancelFrame[2]).toBe('CancelReservation');
      expect(cancelFrame[3]).toEqual({ reservationId: ids.cancelled.wireReservationId });
      c.respond(cancelFrame[1] as string, { status: 'Accepted' });
      await vi.waitFor(async () => expect(await reservation(ids.cancelled!.id)).toMatchObject({ lifecycle: 'Cancelled', enforcement: 'Cancelled' }), WAIT);
      await sleep(QUIET_MS);
      expect(calls('CancelReservation').filter((f) => (f[3] as { reservationId: number }).reservationId === ids.cancelled!.wireReservationId)).toHaveLength(1);
    });

    it('step 5: a ReserveNow without an answer is Unknown and never resent; the Coordinator releases it at its expiry', async () => {
      const d = await newDriver();
      const res = await reserve(stationId, d.id, new Date(Date.now() + 301_000).toISOString());
      ids.unknown = (await res.json()) as ReservationView;
      const frame = await c.next();
      expect(frame[2]).toBe('ReserveNow');
      // No answer: the gateway times out after 500 ms.
      await vi.waitFor(async () => expect(await reservation(ids.unknown!.id)).toMatchObject({ lifecycle: 'Active', enforcement: 'Unknown', lastChargerStatus: 'Timeout' }), WAIT);
      await sleep(1_500);
      expect(calls('ReserveNow').filter((f) => proto.wireIdOf(f[3]) === ids.unknown!.wireReservationId)).toHaveLength(1);
      // Its expiry arrives; the Coordinator's sweep closes it.
      await db.pool.query(`UPDATE operation.reservation SET expires_at = now() - interval '1 second' WHERE id = $1`, [ids.unknown.id]);
      await vi.waitFor(async () => expect(await reservation(ids.unknown!.id)).toMatchObject({ lifecycle: 'Expired', enforcement: 'Cancelled' }), WAIT);
    });

    it('step 6: with every slot reserved another driver is refused, and one slot frees when a reservation is cancelled', async () => {
      // The consumed reservation's session occupies one slot; one more reservation fills the station.
      const a = await newDriver();
      const held = (await (await reserve(stationId, a.id)).json()) as ReservationView;
      const frame = await c.next();
      c.respond(frame[1] as string, { status: 'Accepted' });
      await vi.waitFor(async () => expect((await reservation(held.id)).enforcement).toBe('Confirmed'), WAIT);
      const b = await newDriver();
      const full = await reserve(stationId, b.id);
      expect(full.status).toBe(409);
      expect(((await full.json()) as { error: { code: string } }).error.code).toBe('reservation_no_capacity');
      await op().call('POST', `/api/v1/reservations/${held.id}/cancel`);
      const cancelFrame = await c.next();
      c.respond(cancelFrame[1] as string, { status: 'Accepted' });
      await vi.waitFor(async () => expect((await reservation(held.id)).enforcement).toBe('Cancelled'), WAIT);
      expect((await reserve(stationId, b.id)).status).toBe(201);
      const last = await c.next();
      c.respond(last[1] as string, { status: 'Accepted' });
    });
  });

  it('step 7: no group token in the outbox, the job bodies, the inbound envelopes or the logs; both dead-letter queues are empty', async () => {
    const tokens = (await db.pool.query<{ driver_group_token: string }>('SELECT DISTINCT driver_group_token FROM operation.reservation')).rows.map((r) => r.driver_group_token);
    expect(tokens.length).toBeGreaterThanOrEqual(8);
    const outbox = JSON.stringify((await db.pool.query('SELECT payload FROM messaging.outbox_event')).rows);
    const jobs = coord.jobs.map((j) => j.body).join('');
    expect(jobs.length).toBeGreaterThan(0);
    expect(published.some((p) => p.includes('"CommandOutcome"'))).toBe(true);
    for (const token of tokens) {
      expect(outbox).not.toContain(token);
      expect(jobs).not.toContain(token);
      for (const p of published) expect(p).not.toContain(token);
      for (const l of logLines) expect(l).not.toContain(token);
    }
    expect(await work.peekDlq()).toEqual([]);
    expect(await inbound.peekDlq()).toEqual([]);
  });
});
