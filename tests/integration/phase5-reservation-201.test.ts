import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import type { InboundEventEnvelope, ReservationView } from '@csms/contracts';
import { deriveDriverGroupToken } from '@csms/domain-access';
import type { InboundPublisher } from '@csms/messaging';
import { createLogger } from '@csms/observability';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestCharger } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { REDIS_URL, connectTestRedis, type TestRedis } from '../support/redis.js';
import { SQS_ENDPOINT, createTestQueue, type TestQueue } from '../support/sqs.js';
import { OPERATOR_TOKEN, operator, sqsPublisher, startControl, startCoordinator, startGateway, startProcessor, type StartedCoordinator } from '../support/stack.js';

// Phase 5 task 6, OCPP 2.0.1 (ADR 0009 D4, D6, D8, D10, D12): the same story as phase5-reservation-16.test.ts
// for a 2.0.1 station: an operator reserves a station for a driver, also while the
// station is offline, and the whole path runs for real: Control and PostgreSQL, the outbox, the Coordinator, Redis, the
// owning gateway with its capability probe, the Event Processor and a simulated charger.
//   - The reservation is Pending and says its facts are last known. Nothing is sent while the station is away.
//   - After the reconnect the gateway probes first; a ReserveNow goes out only once the probe succeeded, exactly once.
//   - The charger's answer, not the CSMS, confirms. The driver's real RFID then gets the group token as groupIdToken.
//   - If the reconnect probe says reservations are unsupported or disabled, or does not answer the unverified variable
//     `NonEvseSpecific`, nothing is sent.
// The reservation is for the whole station: the ReserveNow has no evseId, and capacity counts EVSEs.
// Parity exceptions (rule E1): gateway CALL response timeout 500 ms and probe timeout 400 ms (production 30 s), lease renew
// 100 ms; the Coordinator and Processor settings are documented on startCoordinator and startProcessor.
const WAIT = { timeout: 15_000, interval: 50 };
const QUIET_MS = 400;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const BOOT_201 = { reason: 'PowerUp', chargingStation: { vendorName: 'ACME', model: 'Z2' } };
const variable = (name: string, value: string | null) => ({
  attributeStatus: value === null ? 'UnknownVariable' : 'Accepted', component: { name: 'ReservationCtrlr' }, variable: { name }, ...(value !== null && { attributeValue: value }),
});
const probeAnswer = (o: { available?: string; enabled?: string; nonEvse?: string | null } = {}) => ({
  getVariableResult: [variable('Available', o.available ?? 'true'), variable('Enabled', o.enabled ?? 'true'), variable('NonEvseSpecific', o.nonEvse === undefined ? 'true' : o.nonEvse)],
});
const SUPPORTED = probeAnswer();
const DISABLED = probeAnswer({ enabled: 'false' });
const NON_EVSE_NOT_ANSWERED = probeAnswer({ nonEvse: null });

describe('Phase 5 OCPP 2.0.1: reserve a station for a driver, offline first, and the charger confirms', () => {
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
  const gatewayId = `p5s-${randomUUID().slice(0, 6)}`;
  const chargers: TestCharger[] = [];
  let n = 0;
  const logger = createLogger('phase5-201', 'debug', new Writable({ write: (c: Buffer, _e, cb) => void (logLines.push(c.toString()), cb()) }));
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
  const createReservation = (stationId: string, driverId: string, key = randomUUID()) =>
    fetch(`${control.url}/api/v1/stations/${stationId}/reservations`, {
      method: 'POST',
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify({ driverId, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }),
    });
  const getReservation = async (id: string) => (await (await op().call('GET', `/api/v1/reservations/${id}`)).json()) as ReservationView;
  const reservationCalls = (c: TestCharger) => c.history.filter((f) => f[0] === 2 && f[2] === 'ReserveNow');
  const wireIdOf = (f: unknown[]) => (f[3] as { id: number }).id;
  const commandOf = async (reservationId: string) =>
    (await db.pool.query<{ id: string; state: string }>(`SELECT id, state FROM operation.remote_command WHERE reservation_id = $1 AND command_type = 'ReserveNow'`, [reservationId])).rows[0]!;

  async function newDriver(tags = 1): Promise<{ id: string; token: string; idTags: string[] }> {
    const d = (await (await op().call('POST', '/api/v1/drivers', { displayName: 'Phase 5 driver' })).json()) as { id: string };
    const idTags: string[] = [];
    for (let i = 0; i < tags; i++) {
      const idTag = `RFID${randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
      expect((await op().call('POST', `/api/v1/drivers/${d.id}/tags`, { idTag })).status).toBe(201);
      idTags.push(idTag);
    }
    return { id: d.id, token: deriveDriverGroupToken(d.id), idTags };
  }

  /** Connects, boots, and answers the capability probe the gateway sends after the boot reply. */
  async function connect(stationId: string, password: string, probeAnswer: unknown | null = SUPPORTED): Promise<TestCharger> {
    const c = await TestCharger.connect(gw.port, stationId, password, { protocols: ['ocpp2.0.1'] });
    chargers.push(c);
    expect((await c.call('BootNotification', BOOT_201))[2]).toMatchObject({ status: 'Accepted' });
    const probe = await c.next();
    expect(probe[2]).toBe('GetVariables');
    expect(probe[3]).toEqual({
      getVariableData: ['Available', 'Enabled', 'NonEvseSpecific'].map((name) => ({ attributeType: 'Actual', component: { name: 'ReservationCtrlr' }, variable: { name } })),
    });
    if (probeAnswer !== null) c.respond(probe[1] as string, probeAnswer);
    return c;
  }
  /** A station that has booted, been probed (Supported) and reported two free connectors, then goes offline. */
  async function stationWithInventory(): Promise<{ stationId: string; password: string; charger: TestCharger }> {
    const stationId = `P5R-${++n}-${randomUUID().slice(0, 4)}`;
    const { password } = await op().createStation(stationId);
    const charger = await connect(stationId, password);
    await vi.waitFor(async () => expect(await leaseOwner(stationId)).toBe(gatewayId), WAIT);
    // Two EVSEs, and a second connector on the first: three connectors, two slots.
    for (const [evseId, connectorId] of [[1, 1], [1, 2], [2, 1]] as const) {
      await charger.call('StatusNotification', { timestamp: new Date().toISOString(), connectorStatus: 'Available', evseId, connectorId });
    }
    await vi.waitFor(async () => expect((await db.pool.query('SELECT 1 FROM station.evse_connector WHERE station_id = $1', [stationId])).rowCount).toBe(3), WAIT);
    await vi.waitFor(async () => expect((await db.pool.query('SELECT 1 FROM station.reservation_capability WHERE station_id = $1 AND support = $2', [stationId, 'Supported'])).rowCount).toBe(1), WAIT);
    return { stationId, password, charger };
  }
  /** The station drops, and its last report is old enough for the CSMS to call it offline. */
  async function goOffline(stationId: string, charger: TestCharger): Promise<void> {
    charger.close();
    await charger.closed;
    await vi.waitFor(async () => expect(await leaseOwner(stationId)).toBeNull(), WAIT);
    await vi.waitFor(async () => expect((await db.pool.query('SELECT 1 FROM station.station WHERE station_id = $1 AND connected_connection_id IS NULL', [stationId])).rowCount).toBe(1), WAIT);
    await db.pool.query(`UPDATE station.station SET last_seen_at = now() - interval '1 hour' WHERE station_id = $1`, [stationId]);
  }
  async function noCallFor(c: TestCharger, since: number, ms = QUIET_MS) {
    await sleep(ms);
    expect(c.history.slice(since).filter((f) => f[0] === 2 && f[2] === 'ReserveNow')).toEqual([]);
  }

  it('reserves an offline station on its last known facts, sends one ReserveNow after the reconnect probe, and the charger confirms', async () => {
    const { stationId, password, charger } = await stationWithInventory();
    const driver = await newDriver(2);
    await goOffline(stationId, charger);

    // 1. Created while the station is away: Pending, last known, queued, nothing sent.
    const res = await createReservation(stationId, driver.id);
    expect(res.status).toBe(201);
    const created = (await res.json()) as ReservationView;
    expect(created).toMatchObject({ lifecycle: 'Active', enforcement: 'Pending', availabilityBasis: 'last_known', lastChargerStatus: null });
    expect(created.availabilityObservedAt).not.toBeNull();
    expect((await commandOf(created.id)).state).toBe('Queued');
    await sleep(QUIET_MS);
    expect((await commandOf(created.id)).state).toBe('Queued'); // the job found no lease and was acknowledged

    // 2. The station comes back. The probe CALL arrives first, and while it is unanswered no ReserveNow can go out.
    const c = await connect(stationId, password, null);
    const probeAt = c.history.length;
    await noCallFor(c, probeAt, 150); // shorter than the 400 ms probe timeout, so the probe is still open when it is answered
    expect((await commandOf(created.id)).state).toBe('Queued');
    expect((await db.pool.query('SELECT 1 FROM operation.command_attempt WHERE command_id = $1', [(await commandOf(created.id)).id])).rowCount).toBe(0);

    // 3. The probe is answered: the work waiting for it is offered again and goes out, once, as a station-level reservation.
    const probe = c.history.find((f) => f[0] === 2 && f[2] === 'GetVariables')!;
    c.respond(probe[1] as string, SUPPORTED);
    const frame = await c.next();
    expect(frame[0]).toBe(2);
    expect(frame[2]).toBe('ReserveNow');
    expect(frame[3]).toEqual({
      // No evseId: the station chooses the EVSE.
      id: created.wireReservationId,
      expiryDateTime: created.expiresAt,
      idToken: { idToken: driver.token, type: 'Central' },
      groupIdToken: { idToken: driver.token, type: 'Central' },
    });
    // Not confirmed on the CSMS's say-so.
    expect(await getReservation(created.id)).toMatchObject({ lifecycle: 'Active', enforcement: 'Pending' });
    c.respond(frame[1] as string, { status: 'Accepted' });
    await vi.waitFor(async () => expect(await getReservation(created.id)).toMatchObject({ lifecycle: 'Active', enforcement: 'Confirmed', lastChargerStatus: 'Accepted' }), WAIT);
    expect((await commandOf(created.id)).state).toBe('Completed');
    await sleep(QUIET_MS);
    expect(reservationCalls(c)).toHaveLength(1);

    // 4. Any RFID of the driver is recognised as the holder through the groupIdToken, and nobody else is.
    const stranger = await newDriver();
    const rfid = (idToken: string) => ({ idToken: { idToken, type: 'ISO14443' } });
    for (const idToken of driver.idTags) {
      expect((await c.call('Authorize', rfid(idToken)))[2]).toEqual({ idTokenInfo: { status: 'Accepted', groupIdToken: { idToken: driver.token, type: 'Central' } } });
    }
    expect((await c.call('Authorize', rfid(stranger.idTags[0]!)))[2]).toEqual({ idTokenInfo: { status: 'Accepted' } });
    expect((await c.call('Authorize', rfid('NOT-ENROLLED')))[2]).toEqual({ idTokenInfo: { status: 'Invalid' } });
    const started = await c.call('TransactionEvent', {
      eventType: 'Started', seqNo: 0, timestamp: new Date().toISOString(), triggerReason: 'Authorized', reservationId: created.wireReservationId,
      transactionInfo: { transactionId: `p5s-${randomUUID().slice(0, 8)}`, chargingState: 'Charging' }, evse: { id: 1, connectorId: 1 },
      idToken: { idToken: driver.idTags[0], type: 'ISO14443' },
    });
    expect(started[2]).toEqual({ idTokenInfo: { status: 'Accepted', groupIdToken: { idToken: driver.token, type: 'Central' } } });

    // 5. The next reconnect delivers nothing again.
    const again = await connect(stationId, password);
    await sleep(QUIET_MS * 2);
    expect(reservationCalls(again)).toHaveLength(0);
    const sent = chargers.flatMap((x) => reservationCalls(x)).filter((f) => wireIdOf(f) === created.wireReservationId);
    expect(sent).toHaveLength(1);
  });

  it('a reconnect whose probe says reservations are disabled rejects the reservation and sends nothing', async () => {
    const { stationId, password, charger } = await stationWithInventory();
    const driver = await newDriver();
    await goOffline(stationId, charger);
    const created = (await (await createReservation(stationId, driver.id)).json()) as ReservationView;
    expect(created.enforcement).toBe('Pending');

    const c = await connect(stationId, password, DISABLED);
    await vi.waitFor(async () => expect(await getReservation(created.id)).toMatchObject({ lifecycle: 'Active', enforcement: 'Rejected', lastChargerStatus: 'NotSupported' }), WAIT);
    expect((await commandOf(created.id)).state).toBe('Failed');
    await noCallFor(c, 0);
    expect((await db.pool.query('SELECT 1 FROM operation.command_attempt WHERE command_id = $1', [(await commandOf(created.id)).id])).rowCount).toBe(0);
    // The rejected reservation no longer holds a slot or the driver's one reservation, and the station now says unsupported.
    const retry = await createReservation(stationId, driver.id);
    expect(retry.status).toBe(409);
    expect(((await retry.json()) as { error: { code: string } }).error.code).toBe('reservation_not_supported');
  });

  it('a reconnect whose station does not answer the unverified NonEvseSpecific variable keeps the reservation Pending and sends nothing', async () => {
    const { stationId, password, charger } = await stationWithInventory();
    const driver = await newDriver();
    await goOffline(stationId, charger);
    const created = (await (await createReservation(stationId, driver.id)).json()) as ReservationView;
    const c = await connect(stationId, password, NON_EVSE_NOT_ANSWERED);
    await sleep(1_000);
    expect(reservationCalls(c)).toHaveLength(0);
    expect(await getReservation(created.id)).toMatchObject({ lifecycle: 'Active', enforcement: 'Pending', lastChargerStatus: null });
    expect((await commandOf(created.id)).state).toBe('Queued');
    // The verdict is Unknown, not a refusal: the next reconnect that gets a full answer delivers it.
    c.close();
    await c.closed;
    await vi.waitFor(async () => expect(await leaseOwner(stationId)).toBeNull(), WAIT);
    const again = await connect(stationId, password);
    const frame = await again.next();
    expect(frame[2]).toBe('ReserveNow');
    expect(wireIdOf(frame)).toBe(created.wireReservationId);
  });

  it('a reconnect whose probe is never answered keeps the reservation Pending, and the next probe that works delivers it', async () => {
    const { stationId, password, charger } = await stationWithInventory();
    const driver = await newDriver();
    await goOffline(stationId, charger);
    const created = (await (await createReservation(stationId, driver.id)).json()) as ReservationView;

    const silent = await connect(stationId, password, null); // the probe times out after 400 ms
    await sleep(1_000);
    expect(reservationCalls(silent)).toHaveLength(0);
    expect(await getReservation(created.id)).toMatchObject({ lifecycle: 'Active', enforcement: 'Pending' });
    expect((await commandOf(created.id)).state).toBe('Queued');
    expect(await db.pool.query(`SELECT last_probe_outcome, last_probe_failure FROM station.reservation_capability WHERE station_id = $1`, [stationId]).then((r) => r.rows[0])).toMatchObject({ last_probe_outcome: 'Failed', last_probe_failure: 'timeout' });

    silent.close();
    await silent.closed;
    await vi.waitFor(async () => expect(await leaseOwner(stationId)).toBeNull(), WAIT);
    const c = await connect(stationId, password); // answered this time
    const frame = await c.next();
    expect(frame[2]).toBe('ReserveNow');
    expect(wireIdOf(frame)).toBe(created.wireReservationId);
    c.respond(frame[1] as string, { status: 'Accepted' });
    await vi.waitFor(async () => expect(await getReservation(created.id)).toMatchObject({ enforcement: 'Confirmed' }), WAIT);
  });

  it('a station that is online gets its ReserveNow right away, and a charger that refuses it leaves the reservation Rejected', async () => {
    const { stationId, charger } = await stationWithInventory();
    const driver = await newDriver();
    const created = (await (await createReservation(stationId, driver.id)).json()) as ReservationView;
    expect(created.availabilityBasis).toBe('live');
    const frame = await charger.next();
    expect(frame[2]).toBe('ReserveNow');
    charger.respond(frame[1] as string, { status: 'Occupied' });
    await vi.waitFor(async () => expect(await getReservation(created.id)).toMatchObject({ lifecycle: 'Active', enforcement: 'Rejected', lastChargerStatus: 'Occupied' }), WAIT);
    // Refused by the charger: the driver may try again.
    expect((await createReservation(stationId, driver.id)).status).toBe(201);
  });

  it('keeps every group token out of the outbox, the job bodies, the inbound envelopes, the logs and both dead-letter queues', async () => {
    const tokens = (await db.pool.query<{ driver_group_token: string }>('SELECT driver_group_token FROM operation.reservation')).rows.map((r) => r.driver_group_token);
    expect(tokens.length).toBeGreaterThanOrEqual(4);
    const outbox = JSON.stringify((await db.pool.query(`SELECT payload FROM messaging.outbox_event`)).rows);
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

