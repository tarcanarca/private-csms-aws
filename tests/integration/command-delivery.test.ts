import { randomUUID } from 'node:crypto';
import { ReceiveMessageCommand, DeleteMessageCommand } from '@aws-sdk/client-sqs';
import { InboundEventEnvelopeSchema, type InboundEventEnvelope } from '@csms/contracts';
import { createLogger } from '@csms/observability';
import { CommandDelivery, HttpControlClient } from '@csms/ocpp-gateway';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestCharger } from '../support/charger.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { SQS_ENDPOINT, createTestQueue, type TestQueue } from '../support/sqs.js';
import { INTERNAL_TOKEN, operator, sqsPublisher, startControl, startGateway } from '../support/stack.js';

// ADR 0008: Control-side claim + gateway delivery to a simulated charger + CommandOutcome on the inbound queue.
// No Redis and no Coordinator yet: the test supplies the epoch (read from Control's state) and triggers delivery.
const TAG = 'DELIVERTAG01';
const TAG2 = 'DELIVERTAG02'; // a second tag: one live start per station and tag (review finding 3)
const RESPONSE_TIMEOUT_MS = 800; // production default is 30 s (COMMAND_RESPONSE_TIMEOUT_MS)

describe('Command delivery to a connected station (ADR 0008)', () => {
  let db: TestDatabase;
  let queue: TestQueue;
  let control: Awaited<ReturnType<typeof startControl>>;
  let gw: Awaited<ReturnType<typeof startGateway>>;
  let op: ReturnType<typeof operator>;
  let delivery: CommandDelivery;
  let n = 0;

  beforeAll(async () => {
    db = await createTestDatabase();
    queue = await createTestQueue();
    control = await startControl(db.pool);
    const publisher = sqsPublisher(SQS_ENDPOINT, queue.url);
    gw = await startGateway(control.url, { commandResponseTimeoutMs: RESPONSE_TIMEOUT_MS }, { publisher });
    const client = new HttpControlClient(control.url, INTERNAL_TOKEN, { authMs: 2_000, bootMs: 2_000, claimMs: 2_000 });
    delivery = new CommandDelivery(gw.server, client, publisher, createLogger('test', 'silent'), {
      gatewayInstanceId: 'gw-test',
      commandResponseTimeoutMs: RESPONSE_TIMEOUT_MS,
      publishRetryDelaysMs: [50, 100],
    });
    op = operator(control.url);
    const d = (await (await op.call('POST', '/api/v1/drivers', { displayName: 'Delivery' })).json()) as { id: string };
    expect((await op.call('POST', `/api/v1/drivers/${d.id}/tags`, { idTag: TAG })).status).toBe(201);
    expect((await op.call('POST', `/api/v1/drivers/${d.id}/tags`, { idTag: TAG2 })).status).toBe(201);
  });
  afterAll(async () => {
    await gw.server.stop();
    await control.app.close();
    await queue.drop();
    await db.drop();
  });

  /** Connects a charger and gives its connection the epoch Control recorded (task 2.4 will do this itself). */
  async function connect(protocol: 'ocpp1.6' | 'ocpp2.0.1') {
    const stationId = `DL-${++n}`;
    const { password } = await op.createStation(stationId);
    const c = await TestCharger.connect(gw.port, stationId, password, { protocols: [protocol] });
    await vi.waitFor(async () => expect(await epochOf(stationId)).toBeGreaterThan(0));
    const handle = gw.server.getConnection(stationId)!;
    expect(gw.server.setEpoch(stationId, handle.connectionId, await epochOf(stationId))).toBe(true);
    return { stationId, c };
  }
  const epochOf = async (stationId: string) =>
    Number(((await db.pool.query('SELECT connection_epoch AS e FROM station.station WHERE station_id = $1', [stationId])).rows[0] as { e: string }).e);

  async function remoteStart(stationId: string, idTag = TAG): Promise<string> {
    const res = await fetch(`${control.url}/api/v1/stations/${stationId}/commands/remote-start`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-operator-token', 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ idTag, connectorId: 1 }),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }
  const state = async (id: string) =>
    ((await db.pool.query('SELECT state FROM operation.remote_command WHERE id = $1', [id])).rows[0] as { state: string }).state;

  async function nextEnvelope(): Promise<InboundEventEnvelope> {
    const res = await queue.client.send(new ReceiveMessageCommand({ QueueUrl: queue.url, MaxNumberOfMessages: 1, WaitTimeSeconds: 5 }));
    const m = res.Messages?.[0];
    if (!m) throw new Error('no message on the inbound queue');
    await queue.client.send(new DeleteMessageCommand({ QueueUrl: queue.url, ReceiptHandle: m.ReceiptHandle! }));
    return InboundEventEnvelopeSchema.parse(JSON.parse(m.Body!));
  }

  it.each([
    ['ocpp1.6', 'RemoteStartTransaction', '1.6'],
    ['ocpp2.0.1', 'RequestStartTransaction', '2.0.1'],
  ] as const)('%s: sends %s, the charger accepts, an Accepted outcome lands on the queue', async (protocol, action, version) => {
    const { stationId, c } = await connect(protocol);
    const commandId = await remoteStart(stationId);
    const done = delivery.deliver(stationId, commandId);
    const frame = await c.next();
    expect(frame[0]).toBe(2);
    expect(frame[2]).toBe(action);
    expect(JSON.stringify(frame[3])).toContain(TAG);
    c.respond(frame[1] as string, { status: 'Accepted' });
    await expect(done).resolves.toMatchObject({ delivered: true, outcome: 'Accepted' });

    const env = await nextEnvelope();
    expect(env).toMatchObject({
      eventType: 'CommandOutcome', stationId, ocppVersion: version, ocppMessageId: frame[1],
      payload: { commandId, outcome: 'Accepted' },
    });
    expect(JSON.stringify(env)).not.toContain(TAG);
    expect(await state(commandId)).toBe('Dispatched');
    // Control accepts the envelope as published.
    const processed = await fetch(`${control.url}/internal/ocpp/events`, {
      method: 'POST',
      headers: { authorization: `Bearer ${INTERNAL_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(env),
    });
    expect(processed.status).toBe(200);
    expect(await state(commandId)).toBe('Acknowledged');
    c.close();
  });

  it('a charger that does not answer produces a Timeout outcome', async () => {
    const { stationId, c } = await connect('ocpp1.6');
    const commandId = await remoteStart(stationId);
    await expect(delivery.deliver(stationId, commandId)).resolves.toMatchObject({ delivered: true, outcome: 'Timeout' });
    expect(await c.next()).toMatchObject([2, expect.any(String), 'RemoteStartTransaction', expect.anything()]);
    expect((await nextEnvelope()).payload).toMatchObject({ commandId, outcome: 'Timeout' });
    c.close();
  });

  it('a socket that drops after the send produces a ConnectionLost outcome', async () => {
    const { stationId, c } = await connect('ocpp1.6');
    const commandId = await remoteStart(stationId);
    const done = delivery.deliver(stationId, commandId);
    await c.next();
    c.ws.terminate();
    await expect(done).resolves.toMatchObject({ delivered: true, outcome: 'ConnectionLost' });
    expect((await nextEnvelope()).payload).toMatchObject({ commandId, outcome: 'ConnectionLost' });
  });

  it('a wrong epoch is fenced: nothing is sent and the command stays Queued', async () => {
    const { stationId, c } = await connect('ocpp1.6');
    const handle = gw.server.getConnection(stationId)!;
    gw.server.setEpoch(stationId, handle.connectionId, (await epochOf(stationId)) + 1);
    const commandId = await remoteStart(stationId);
    await expect(delivery.deliver(stationId, commandId)).resolves.toMatchObject({ delivered: false, reason: 'fenced' });
    await expect(c.next(300)).rejects.toThrow(/timed out/);
    expect(await state(commandId)).toBe('Queued');
    c.close();
  });

  it('deliverQueued sends a Queued backlog in creation order', async () => {
    const { stationId, c } = await connect('ocpp1.6');
    const first = await remoteStart(stationId);
    const second = await remoteStart(stationId, TAG2);
    const done = delivery.deliverQueued(stationId);
    for (const id of [first, second]) {
      const frame = await c.next();
      c.respond(frame[1] as string, { status: 'Rejected' });
      expect((await nextEnvelope()).payload).toMatchObject({ commandId: id, outcome: 'Rejected' });
    }
    expect((await done).map((r) => r.delivered && r.outcome)).toEqual(['Rejected', 'Rejected']);
    c.close();
  });
});
