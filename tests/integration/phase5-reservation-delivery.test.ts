import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import type { CommandState, InboundEventEnvelope } from '@csms/contracts';
import type { InboundPublisher } from '@csms/messaging';
import { createLogger } from '@csms/observability';
import { PgReservationRepository } from '@csms/persistence';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestCharger, type Frame } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { REDIS_URL, connectTestRedis, type TestRedis } from '../support/redis.js';
import { SQS_ENDPOINT, createTestQueue, type TestQueue } from '../support/sqs.js';
import { BOOT_PAYLOAD, operator, sqsPublisher, startControl, startCoordinator, startGateway, startProcessor, type StartedCoordinator } from '../support/stack.js';

// Phase 5 task 4 demo (ADR 0009 D2, D8, D11, D12): a ReserveNow and a CancelReservation travel from Control through the outbox,
// the real Coordinator, Redis, the owning gateway and a charger, and the answers settle the reservation through SQS and the
// real Event Processor. The reservations here are written straight to the repository, to test delivery on its own; the operator
// API that creates them is covered by phase5-reservation-api.test.ts.
// Since task 5 a ReserveNow is only sent on a connection whose capability probe succeeded (D10), so every connection here
// answers the probe the gateway sends after the boot reply (`bootAndProbe`).
const WAIT = { timeout: 15_000, interval: 50 };
const QUIET_MS = 300;
const BOOT_201 = { reason: 'PowerUp', chargingStation: { vendorName: 'ACME', model: 'Z2' } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PROTOS = [
  {
    label: '1.6', protocol: 'ocpp1.6' as const,
    boot: (c: TestCharger) => c.call('BootNotification', BOOT_PAYLOAD),
    probeAction: 'GetConfiguration',
    probeOk: { configurationKey: [{ key: 'SupportedFeatureProfiles', readonly: true, value: 'Core,Reservation' }, { key: 'ReserveConnectorZeroSupported', readonly: true, value: 'true' }] },
    reserve: (token: string, wireId: number, expiresAt: string) => ({ connectorId: 0, expiryDate: expiresAt, idTag: token, parentIdTag: token, reservationId: wireId }),
  },
  {
    label: '2.0.1', protocol: 'ocpp2.0.1' as const,
    boot: (c: TestCharger) => c.call('BootNotification', BOOT_201),
    probeAction: 'GetVariables',
    probeOk: {
      getVariableResult: ['Available', 'Enabled', 'NonEvseSpecific'].map((v) => ({ attributeStatus: 'Accepted', component: { name: 'ReservationCtrlr' }, variable: { name: v }, attributeValue: 'true' })),
    },
    reserve: (token: string, wireId: number, expiresAt: string) => ({ id: wireId, expiryDateTime: expiresAt, idToken: { idToken: token, type: 'Central' }, groupIdToken: { idToken: token, type: 'Central' } }),
  },
];

describe('Phase 5 reservation delivery: Control, outbox, Coordinator, Redis, gateway, charger and back', () => {
  let db: TestDatabase;
  let inbound: TestQueue;
  let work: TestQueue;
  let redis: TestRedis;
  let control: Awaited<ReturnType<typeof startControl>>;
  let processor: ReturnType<typeof startProcessor>;
  let gw: Awaited<ReturnType<typeof startGateway>>;
  let coord: StartedCoordinator;
  let reservations: PgReservationRepository;
  const published: string[] = [];
  const logLines: string[] = [];
  const tokens: string[] = [];
  const gatewayId = `p5-${randomUUID().slice(0, 6)}`;
  let n = 0;
  const logger = createLogger('phase5', 'debug', new Writable({ write: (c: Buffer, _e, cb) => void (logLines.push(c.toString()), cb()) }));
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
    control = await startControl(db.pool, { logger });
    gw = await startGateway(
      control.url,
      { gatewayInstanceId: gatewayId, commandResponseTimeoutMs: 500, leaseRenewMs: 100, leaseTtlMs: 5_000 },
      { logger, probe: true, publisher: capturing(sqsPublisher(SQS_ENDPOINT, inbound.url)), redis: { url: REDIS_URL, keyPrefix: redis.prefix } },
    );
    processor = startProcessor(SQS_ENDPOINT, inbound.url, control.url);
    coord = await startCoordinator({
      databaseUrl: db.url, controlBaseUrl: control.url, commandQueueUrl: work.url, sqsEndpoint: SQS_ENDPOINT,
      redisUrl: REDIS_URL, redisKeyPrefix: redis.prefix, logger,
    });
    reservations = new PgReservationRepository(db.pool);
  });
  afterAll(async () => {
    await coord?.stop();
    await processor?.stop();
    await gw?.server.stop();
    await control?.app.close();
    await work?.drop();
    await inbound?.drop();
    await redis?.drop();
    await db?.drop();
  });

  const cmdState = async (id: string) =>
    ((await db.pool.query('SELECT state FROM operation.remote_command WHERE id = $1', [id])).rows[0] as { state: CommandState }).state;
  const rsv = async (id: string) =>
    (await db.pool.query('SELECT lifecycle, enforcement, last_charger_status FROM operation.reservation WHERE id = $1', [id])).rows[0] as {
      lifecycle: string; enforcement: string; last_charger_status: string | null;
    };
  const attempts = async (commandId: string) =>
    (await db.pool.query('SELECT outcome FROM operation.command_attempt WHERE command_id = $1', [commandId])).rows as Array<{ outcome: string | null }>;

  async function newDriver() {
    const { rows } = await db.pool.query<{ id: string; group_token: string }>(`INSERT INTO access.driver (display_name) VALUES ('P5') RETURNING id, group_token`);
    tokens.push(rows[0]!.group_token);
    return { id: rows[0]!.id, token: rows[0]!.group_token };
  }
  /** What task 5's service will do: the reservation, its ReserveNow command and the outbox row in one transaction. */
  async function reserve(stationId: string) {
    const d = await newDriver();
    const now = new Date();
    return reservations.withTransaction(async (tx) => {
      await tx.lockStationForReservations(stationId);
      const { reservation } = await tx.insertReservation(
        { requestIdempotencyKey: randomUUID(), stationId, driverId: d.id, driverGroupToken: d.token, expiresAt: new Date(now.getTime() + 3_600_000).toISOString(), availabilityBasis: 'live', availabilityObservedAt: now.toISOString() },
        now.toISOString(),
      );
      const { commandId } = await tx.enqueueOperation(reservation.id, 'ReserveNow', now.toISOString());
      return { reservation, commandId, token: d.token };
    });
  }
  /** What task 8 will do on cancellation, written by hand: mark the reservation cancelled and enqueue the operation. */
  async function cancel(reservationId: string) {
    await db.pool.query(`UPDATE operation.reservation SET lifecycle = 'Cancelled', enforcement = 'CancelPending' WHERE id = $1`, [reservationId]);
    return reservations.withTransaction((tx) => tx.enqueueOperation(reservationId, 'CancelReservation', new Date().toISOString()));
  }
  const leaseOwner = (stationId: string) => redis.client.hget(`${redis.prefix}csms:lease:{${stationId}}`, 'gatewayInstanceId');

  describe.each(PROTOS)('OCPP $label', (proto) => {
    let stationId: string;
    let password: string;
    let c: TestCharger;
    const op = () => operator(control.url);
    /** The reservation id the station was told: `reservationId` in 1.6, `id` in 2.0.1. */
    const wireIdOf = (payload: unknown) => (payload as Record<string, unknown>)[proto.protocol === 'ocpp1.6' ? 'reservationId' : 'id'];

    /** Boots the station and answers the capability probe the gateway sends after the boot reply (ADR 0009 D10). */
    async function bootAndProbe(charger: TestCharger) {
      expect((await proto.boot(charger))[2]).toMatchObject({ status: 'Accepted' });
      const probe = await charger.next();
      expect(probe[2]).toBe(proto.probeAction);
      charger.respond(probe[1] as string, proto.probeOk);
    }
    const reserveCalls = () => c.history.filter((f) => f[0] === 2 && f[2] === 'ReserveNow').length;

    beforeAll(async () => {
      stationId = `P5D-${proto.label.replace('.', '')}-${++n}-${randomUUID().slice(0, 4)}`;
      ({ password } = await op().createStation(stationId));
      c = await TestCharger.connect(gw.port, stationId, password, { protocols: [proto.protocol] });
      await bootAndProbe(c);
      await vi.waitFor(async () => expect(await leaseOwner(stationId)).toBe(gatewayId), WAIT);
    });
    afterAll(() => c?.close());

    async function expectCall(action: string): Promise<Frame> {
      const frame = await c.next();
      expect(frame[0]).toBe(2);
      expect(frame[2]).toBe(action);
      return frame;
    }

    it('delivers a station-level ReserveNow to the owning gateway once, and Accepted confirms the reservation', async () => {
      const { reservation, commandId, token } = await reserve(stationId);
      const frame = await expectCall('ReserveNow');
      expect(frame[3]).toEqual(proto.reserve(token, reservation.wireReservationId, reservation.expiresAt));
      expect(await cmdState(commandId)).toBe('Dispatched');
      expect(await rsv(reservation.id)).toMatchObject({ lifecycle: 'Active', enforcement: 'Pending' }); // not Confirmed on the CSMS's say-so
      c.respond(frame[1] as string, { status: 'Accepted' });
      await vi.waitFor(async () => expect(await cmdState(commandId)).toBe('Completed'), WAIT);
      expect(await rsv(reservation.id)).toMatchObject({ lifecycle: 'Active', enforcement: 'Confirmed', last_charger_status: 'Accepted' });
      expect(await attempts(commandId)).toEqual([{ outcome: 'Accepted' }]);
      await vi.waitFor(async () => {
        const d = await work.depth();
        expect(d.visible + d.inFlight).toBe(0); // the job was acknowledged once the command left Queued
      }, WAIT);
      await sleep(QUIET_MS);
      expect(reserveCalls()).toBe(1); // the only ReserveNow this connection received
    });

    it('a CancelReservation for that reservation reaches the same station with the wire id, and Accepted releases it', async () => {
      const first = (await db.pool.query<{ id: string; wire_reservation_id: number }>(
        `SELECT id, wire_reservation_id FROM operation.reservation WHERE station_id = $1 AND enforcement = 'Confirmed' ORDER BY created_at LIMIT 1`, [stationId],
      )).rows[0]!;
      const { commandId } = await cancel(first.id);
      const frame = await expectCall('CancelReservation');
      expect(frame[3]).toEqual({ reservationId: first.wire_reservation_id });
      c.respond(frame[1] as string, { status: 'Accepted' });
      await vi.waitFor(async () => expect(await cmdState(commandId)).toBe('Completed'), WAIT);
      expect(await rsv(first.id)).toMatchObject({ lifecycle: 'Cancelled', enforcement: 'Cancelled', last_charger_status: 'Accepted' });
    });

    it.each(['Faulted', 'Occupied', 'Rejected', 'Unavailable'])('a ReserveNow the station answers %s is Rejected and keeps the station\'s word', async (status) => {
      const { reservation, commandId } = await reserve(stationId);
      const frame = await expectCall('ReserveNow');
      c.respond(frame[1] as string, { status });
      await vi.waitFor(async () => expect(await cmdState(commandId)).toBe('Rejected'), WAIT);
      expect(await rsv(reservation.id)).toMatchObject({ lifecycle: 'Active', enforcement: 'Rejected', last_charger_status: status });
    });

    it('a station that never answers leaves the reservation Unknown, and the ReserveNow is never resent', async () => {
      const { reservation, commandId } = await reserve(stationId);
      const frame = await expectCall('ReserveNow'); // no reply: the gateway times out after 500 ms
      await vi.waitFor(async () => expect(await cmdState(commandId)).toBe('Indeterminate'), WAIT);
      expect(await rsv(reservation.id)).toMatchObject({ lifecycle: 'Active', enforcement: 'Unknown', last_charger_status: 'Timeout' });
      await sleep(1_500); // longer than a job retry backoff: the Coordinator must not resend
      expect(await attempts(commandId)).toHaveLength(1);
      const sent = c.history.filter((f) => f[0] === 2 && f[2] === 'ReserveNow' && wireIdOf(f[3]) === reservation.wireReservationId);
      expect(sent).toHaveLength(1);
      // A response after the timeout has no pending call: the gateway ignores it, so nothing changes. (A late outcome that
      // does reach Control, for example one published after a retry, is covered in reservation-operations.test.ts.)
      c.respond(frame[1] as string, { status: 'Accepted' });
      await sleep(QUIET_MS);
      expect(await rsv(reservation.id)).toMatchObject({ enforcement: 'Unknown' });
      expect(await cmdState(commandId)).toBe('Indeterminate');
    });

    it('a CALLERROR is a failed command and a Rejected reservation; an invalid answer is Unknown', async () => {
      const a = await reserve(stationId);
      const fa = await expectCall('ReserveNow');
      c.respondError(fa[1] as string, 'NotSupported');
      await vi.waitFor(async () => expect(await cmdState(a.commandId)).toBe('Failed'), WAIT);
      expect(await rsv(a.reservation.id)).toMatchObject({ enforcement: 'Rejected', last_charger_status: 'CallError' });
      const b = await reserve(stationId);
      const fb = await expectCall('ReserveNow');
      c.respond(fb[1] as string, { status: 'Maybe' });
      await vi.waitFor(async () => expect(await cmdState(b.commandId)).toBe('Indeterminate'), WAIT);
      expect(await rsv(b.reservation.id)).toMatchObject({ enforcement: 'Unknown', last_charger_status: 'InvalidResponse' });
    });

    it('work created while the station is offline is delivered once on reconnect, and not again on the next one', async () => {
      c.close();
      await c.closed;
      await vi.waitFor(async () => expect(await leaseOwner(stationId)).toBeNull(), WAIT);
      const { reservation, commandId } = await reserve(stationId);
      await sleep(QUIET_MS);
      expect(await cmdState(commandId)).toBe('Queued'); // no lease, so the job was acknowledged and the command waits
      c = await TestCharger.connect(gw.port, stationId, password, { protocols: [proto.protocol] });
      await bootAndProbe(c);
      const frame = await expectCall('ReserveNow');
      expect(wireIdOf(frame[3])).toBe(reservation.wireReservationId);
      c.respond(frame[1] as string, { status: 'Accepted' });
      await vi.waitFor(async () => expect(await rsv(reservation.id)).toMatchObject({ enforcement: 'Confirmed' }), WAIT);
      c.close();
      await c.closed;
      c = await TestCharger.connect(gw.port, stationId, password, { protocols: [proto.protocol] });
      await bootAndProbe(c);
      await sleep(QUIET_MS * 2);
      expect(reserveCalls()).toBe(0); // the second reconnect delivers nothing
    });

    it('does not send a ReserveNow for a reservation cancelled before it was claimed', async () => {
      c.close();
      await c.closed;
      await vi.waitFor(async () => expect(await leaseOwner(stationId)).toBeNull(), WAIT);
      const { reservation, commandId } = await reserve(stationId);
      await db.pool.query(`UPDATE operation.reservation SET lifecycle = 'Cancelled', enforcement = 'Cancelled' WHERE id = $1`, [reservation.id]);
      c = await TestCharger.connect(gw.port, stationId, password, { protocols: [proto.protocol] });
      await bootAndProbe(c);
      await sleep(QUIET_MS * 2);
      expect(reserveCalls()).toBe(0);
      expect(await cmdState(commandId)).toBe('Queued');
      expect(await attempts(commandId)).toEqual([]);
    });
  });

  it('keeps every group token out of the outbox, the job bodies, the inbound envelopes, the logs and both dead-letter queues', async () => {
    expect(tokens.length).toBeGreaterThan(5);
    const outbox = JSON.stringify((await db.pool.query(`SELECT payload FROM messaging.outbox_event WHERE event_type = 'CommandRequested'`)).rows);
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
