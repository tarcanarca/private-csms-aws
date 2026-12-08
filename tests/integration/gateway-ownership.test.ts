import { randomUUID } from 'node:crypto';
import { WakeupPublisher, leaseKey, readLease } from '@csms/ocpp-gateway';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestCharger } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { REDIS_URL, connectTestRedis, type TestRedis } from '../support/redis.js';
import { SQS_ENDPOINT, createTestQueue, type TestQueue } from '../support/sqs.js';
import { operator, sqsPublisher, startControl, startGateway } from '../support/stack.js';

// ADR 0008 Redis ownership: two gateway instances in one process share Control, PostgreSQL and Redis.
const TAG = 'OWNERTAG0001';
const RENEW_MS = 100;
type Gw = Awaited<ReturnType<typeof startGateway>>;

describe('Gateway ownership across instances (ADR 0008)', () => {
  let db: TestDatabase;
  let queue: TestQueue;
  let redis: TestRedis;
  let control: Awaited<ReturnType<typeof startControl>>;
  let op: ReturnType<typeof operator>;
  let gwA: Gw; // short renew: notices a supersede quickly
  let gwSlow: Gw; // renews every 30 s: still holds its socket when the test publishes a wakeup to it
  let gwB: Gw;
  let publisher: WakeupPublisher;
  const ids = { a: `gw-a-${randomUUID().slice(0, 6)}`, slow: `gw-s-${randomUUID().slice(0, 6)}`, b: `gw-b-${randomUUID().slice(0, 6)}` };
  let n = 0;

  beforeAll(async () => {
    db = await createTestDatabase();
    queue = await createTestQueue();
    redis = await connectTestRedis();
    control = await startControl(db.pool);
    const pub = sqsPublisher(SQS_ENDPOINT, queue.url);
    const common = { commandResponseTimeoutMs: 1_500 };
    const redisOpts = { url: REDIS_URL, keyPrefix: redis.prefix };
    gwA = await startGateway(control.url, { ...common, gatewayInstanceId: ids.a, leaseRenewMs: RENEW_MS, leaseTtlMs: 5_000 }, { publisher: pub, redis: redisOpts });
    gwSlow = await startGateway(control.url, { ...common, gatewayInstanceId: ids.slow, leaseRenewMs: 30_000, leaseTtlMs: 60_000 }, { publisher: pub, redis: redisOpts });
    gwB = await startGateway(control.url, { ...common, gatewayInstanceId: ids.b, leaseRenewMs: RENEW_MS, leaseTtlMs: 5_000 }, { publisher: pub, redis: redisOpts });
    publisher = new WakeupPublisher(redis.client);
    op = operator(control.url);
    const d = (await (await op.call('POST', '/api/v1/drivers', { displayName: 'Owner' })).json()) as { id: string };
    expect((await op.call('POST', `/api/v1/drivers/${d.id}/tags`, { idTag: TAG })).status).toBe(201);
  });
  afterAll(async () => {
    await Promise.all([gwA, gwSlow, gwB].map((g) => g.server.stop()));
    await control.app.close();
    await queue.drop();
    await redis.drop();
    await db.drop();
  });

  const lease = (stationId: string) => readLease(redis.client, stationId, redis.prefix);
  const state = async (id: string) =>
    ((await db.pool.query('SELECT state FROM operation.remote_command WHERE id = $1', [id])).rows[0] as { state: string }).state;
  const epochOf = async (stationId: string) =>
    Number(((await db.pool.query('SELECT connection_epoch AS e FROM station.station WHERE station_id = $1', [stationId])).rows[0] as { e: string }).e);
  async function remoteStart(stationId: string): Promise<string> {
    const res = await fetch(`${control.url}/api/v1/stations/${stationId}/commands/remote-start`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-operator-token', 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ idTag: TAG, connectorId: 1 }),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }
  async function station() {
    const stationId = `OWN-${++n}`;
    const { password } = await op.createStation(stationId);
    return { stationId, password };
  }

  it('a station that moves to another gateway: the old socket closes 4000, the lease names the new owner, wakeups are fenced', async () => {
    const { stationId, password } = await station();
    const c1 = await TestCharger.connect(gwA.port, stationId, password);
    await vi.waitFor(async () => expect(await lease(stationId)).toMatchObject({ gatewayInstanceId: ids.a, epoch: 1 }));
    expect(gwA.server.getConnection(stationId)?.epoch).toBe(1);

    const c2 = await TestCharger.connect(gwB.port, stationId, password);
    await expect(c1.closed).resolves.toEqual({ code: 4000 });
    await vi.waitFor(async () => expect(await lease(stationId)).toMatchObject({ gatewayInstanceId: ids.b, epoch: 2 }));
    expect(await epochOf(stationId)).toBe(2);
    expect(gwB.server.getConnection(stationId)?.epoch).toBe(2);
    expect(gwA.server.getConnection(stationId)).toBeUndefined();
    // The old connection closing must not have deleted the new owner's lease.
    await new Promise((r) => setTimeout(r, 3 * RENEW_MS));
    expect(await lease(stationId)).toMatchObject({ gatewayInstanceId: ids.b, epoch: 2 });

    const commandId = await remoteStart(stationId);
    // A wakeup to the old gateway delivers nothing: it has no connection for the station.
    expect(await publisher.publish(ids.a, { stationId, commandId })).toBe(1);
    await new Promise((r) => setTimeout(r, 400)); // (TestCharger.next would leave a stale waiter behind on timeout)
    expect(await state(commandId)).toBe('Queued'); // never claimed, so nothing was sent
    // A wakeup to the owner delivers the CALL.
    expect(await publisher.publish(ids.b, { stationId, commandId })).toBe(1);
    const frame = await c2.next();
    expect(frame[2]).toBe('RemoteStartTransaction');
    c2.respond(frame[1] as string, { status: 'Accepted' });
    await vi.waitFor(async () => expect(await state(commandId)).toBe('Dispatched'));

    // Disconnect releases the lease.
    c2.close();
    await vi.waitFor(async () => expect(await lease(stationId)).toBeNull());
  });

  it('a wakeup to a gateway that still holds the old socket is rejected by the claim fence', async () => {
    const { stationId, password } = await station();
    const c1 = await TestCharger.connect(gwSlow.port, stationId, password);
    await vi.waitFor(async () => expect(gwSlow.server.getConnection(stationId)?.epoch).toBe(1));
    const c2 = await TestCharger.connect(gwB.port, stationId, password);
    await vi.waitFor(async () => expect(await lease(stationId)).toMatchObject({ gatewayInstanceId: ids.b, epoch: 2 }));
    expect(gwSlow.server.getConnection(stationId)?.epoch).toBe(1); // its renew has not run yet

    const commandId = await remoteStart(stationId);
    await publisher.publish(ids.slow, { stationId, commandId });
    await expect(c1.next(500)).rejects.toThrow(/timed out/); // fenced: nothing sent on the old socket
    expect(await state(commandId)).toBe('Queued');

    await publisher.publish(ids.b, { stationId, commandId });
    const frame = await c2.next();
    expect(frame[2]).toBe('RemoteStartTransaction');
    c2.respond(frame[1] as string, { status: 'Accepted' });
    await vi.waitFor(async () => expect(await state(commandId)).toBe('Dispatched'));
    c1.ws.terminate();
    c2.close();
  });

  it('commands queued while the station was away are delivered when it connects (no wakeup needed)', async () => {
    const { stationId, password } = await station();
    const commandId = await remoteStart(stationId);
    const c = await TestCharger.connect(gwA.port, stationId, password);
    const frame = await c.next();
    expect(frame[2]).toBe('RemoteStartTransaction');
    c.respond(frame[1] as string, { status: 'Accepted' });
    await vi.waitFor(async () => expect(await state(commandId)).toBe('Dispatched'));
    c.close();
  });

  it('a lease lost while connected (Redis restart): the next renew re-registers and delivers a command created in the gap', async () => {
    const { stationId, password } = await station();
    const c = await TestCharger.connect(gwA.port, stationId, password);
    await vi.waitFor(async () => expect(await lease(stationId)).toMatchObject({ gatewayInstanceId: ids.a, epoch: 1 }));
    await redis.client.del(leaseKey(stationId, redis.prefix)); // simulates a Redis restart; no Coordinator is running
    const commandId = await remoteStart(stationId);
    const frame = await c.next(5_000); // found by the re-list after the renew reports the lease missing
    expect(frame[2]).toBe('RemoteStartTransaction');
    c.respond(frame[1] as string, { status: 'Accepted' });
    await vi.waitFor(async () => expect(await state(commandId)).toBe('Dispatched'));
    await vi.waitFor(async () => expect(await lease(stationId)).toMatchObject({ gatewayInstanceId: ids.a, epoch: 1 }));
    await expect(c.next(400)).rejects.toThrow(/timed out/); // delivered once
    c.close();
  });
  it('Redis down: inbound OCPP works, the epoch is set and queued commands are still delivered', async () => {
    const down = await startGateway(
      control.url,
      { commandResponseTimeoutMs: 1_500, gatewayInstanceId: `gw-down-${randomUUID().slice(0, 6)}`, redisCommandTimeoutMs: 200, leaseRenewMs: 100, leaseTtlMs: 5_000 },
      { publisher: sqsPublisher(SQS_ENDPOINT, queue.url), redis: { url: 'redis://127.0.0.1:1', keyPrefix: redis.prefix } },
    );
    try {
      const { stationId, password } = await station();
      const commandId = await remoteStart(stationId);
      const c = await TestCharger.connect(down.port, stationId, password);
      const frame = await c.next(5_000); // direct claim, fenced by Control, no Redis involved
      expect(frame[2]).toBe('RemoteStartTransaction');
      expect(down.server.getConnection(stationId)?.epoch).toBe(1);
      c.respond(frame[1] as string, { status: 'Accepted' });
      await vi.waitFor(async () => expect(await state(commandId)).toBe('Dispatched'));
      const reply = await c.call('Heartbeat', {});
      expect(reply[0]).toBe(3);
      c.close();
    } finally {
      await down.server.stop();
    }
  });
});
