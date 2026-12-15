import { createLogger } from '@csms/observability';
import { startTestMetrics } from '@csms/observability/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEventHandler } from './handler.js';

const envelope = {
  schemaVersion: 1,
  idempotencyKey: '1.6:CP1:11111111-1111-4111-8111-111111111111:m1:StatusNotification',
  stationId: 'CP1',
  ocppVersion: '1.6',
  connectionId: '11111111-1111-4111-8111-111111111111',
  ocppMessageId: 'm1',
  receivedAt: '2026-12-02T10:00:00.000Z',
  eventType: 'StatusNotification',
  payload: { connectorId: 1, status: 'Available', errorCode: 'NoError' },
};
const meta = { messageId: 'x', receiveCount: 1 };
const handler = (status: number | Error) =>
  createEventHandler(
    { postEvent: async () => { if (status instanceof Error) throw status; return status; } },
    createLogger('test', 'silent'),
  );

describe('event handler', () => {
  it.each([
    [200, 'ack'],
    [409, 'retry'],
    [500, 'retry'],
    [503, 'retry'],
    [401, 'retry'],
    [400, 'reject'],
    [422, 'reject'],
  ] as const)('Control %i -> %s', async (status, expected) => {
    expect(await handler(status)(JSON.stringify(envelope), meta)).toBe(expected);
  });
  it('retries on a network error or timeout', async () => {
    expect(await handler(new Error('ECONNREFUSED'))(JSON.stringify(envelope), meta)).toBe('retry');
  });
  it('rejects unparseable or invalid envelopes without calling Control', async () => {
    let called = false;
    const h = createEventHandler({ postEvent: async () => { called = true; return 200; } }, createLogger('test', 'silent'));
    expect(await h('not json', meta)).toBe('reject');
    expect(await h(JSON.stringify({ ...envelope, schemaVersion: 2 }), meta)).toBe('reject');
    expect(called).toBe(false);
  });
});

describe('event handler metrics (docs/OBSERVABILITY.md)', () => {
  const holder = { m: undefined as ReturnType<typeof startTestMetrics> | undefined };
  beforeAll(() => void (holder.m = startTestMetrics()));
  afterAll(async () => holder.m?.stop());
  beforeEach(async () => holder.m!.reset());

  const outcome = (o: string) => holder.m!.total('csms.inbound.outcome', { outcome: o });
  const run = (client: Parameters<typeof createEventHandler>[0], body = JSON.stringify(envelope)) =>
    createEventHandler(client, createLogger('test', 'silent'))(body, meta);

  it("labels an accepted event with Control's own outcome", async () => {
    await run({ postEvent: async () => ({ status: 200, outcome: 'duplicate' }) });
    await run({ postEvent: async () => ({ status: 200, outcome: 'buffered' }) });
    await run({ postEvent: async () => 200 });
    expect(await outcome('duplicate')).toBe(1);
    expect(await outcome('buffered')).toBe(1);
    expect(await outcome('applied')).toBe(1);
  });

  it('counts retries (5xx, 409, network error) and poison (400, 422, invalid envelope) separately', async () => {
    await run({ postEvent: async () => 503 });
    await run({ postEvent: async () => 409 });
    await run({ postEvent: async () => { throw new Error('ECONNREFUSED'); } });
    await run({ postEvent: async () => 422 });
    await run({ postEvent: async () => 400 });
    await run({ postEvent: async () => 200 }, 'not json');
    expect(await outcome('retry')).toBe(3);
    expect(await outcome('poison')).toBe(3);
  });

  it('records the age of the message when processing starts, in seconds, from receivedAt', async () => {
    await run({ postEvent: async () => 200 });
    const [p] = await holder.m!.read('csms.inbound.message.age');
    expect(p?.labels).toEqual({ queue: 'inbound' });
    expect(p?.value).toBe(1);
    // The fixture was received on 2026-12-02; the test runs later, so the age is positive and in seconds, not milliseconds.
    expect(p!.sum!).toBeGreaterThan(0);
    expect(p!.sum!).toBeLessThan(10 * 365 * 24 * 3600);
  });

  it('a negative age (clock skew between gateway and processor) is recorded as 0, not dropped', async () => {
    const future = JSON.stringify({ ...envelope, receivedAt: new Date(Date.now() + 60_000).toISOString() });
    await run({ postEvent: async () => 200 }, future);
    const [p] = await holder.m!.read('csms.inbound.message.age');
    expect(p?.sum).toBe(0);
  });
});
