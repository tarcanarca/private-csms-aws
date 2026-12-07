import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { createLogger } from '@csms/observability';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { REDIS_URL, connectTestRedis, type TestRedis } from '../../../tests/support/redis.js';
import { WakeupPublisher, WakeupSubscriber, wakeupChannel } from './wakeup.js';

describe('wakeups over Redis Pub/Sub', () => {
  let r: TestRedis;
  let sub: Redis;
  const id = `gw-${randomUUID().slice(0, 8)}`;
  const calls: Array<[string, string]> = [];
  let throwNext = false;
  let subscriber: WakeupSubscriber;
  beforeAll(async () => {
    r = await connectTestRedis();
    sub = new Redis(REDIS_URL);
    subscriber = new WakeupSubscriber(
      sub,
      id,
      async (s, c) => {
        calls.push([s, c]);
        if (throwNext) throw new Error('boom');
      },
      createLogger('test', 'silent'),
    );
    await subscriber.start();
  });
  afterAll(async () => {
    await subscriber.stop();
    sub.disconnect();
    await r.drop();
  });

  it('delivers a published wakeup to the handler', async () => {
    const n = await new WakeupPublisher(r.client).publish(id, { stationId: 'CP-1', commandId: 'cmd-1' });
    expect(n).toBe(1);
    await vi.waitFor(() => expect(calls).toContainEqual(['CP-1', 'cmd-1']));
  });

  it('ignores malformed messages and keeps working; handler errors are contained', async () => {
    const before = calls.length;
    for (const bad of ['not json', '{}', '{"stationId":"CP 1","commandId":"x"}', '{"stationId":"CP-1"}', '[]'])
      await r.client.publish(wakeupChannel(id), bad);
    throwNext = true;
    await new WakeupPublisher(r.client).publish(id, { stationId: 'CP-2', commandId: 'cmd-2' });
    await vi.waitFor(() => expect(calls).toContainEqual(['CP-2', 'cmd-2']));
    throwNext = false;
    await new WakeupPublisher(r.client).publish(id, { stationId: 'CP-3', commandId: 'cmd-3' });
    await vi.waitFor(() => expect(calls).toContainEqual(['CP-3', 'cmd-3']));
    expect(calls.length - before).toBe(2);
  });

  it('a wakeup for another gateway instance is not received here', async () => {
    const before = calls.length;
    expect(await new WakeupPublisher(r.client).publish(`other-${id}`, { stationId: 'CP-4', commandId: 'c' })).toBe(0);
    await new Promise((res) => setTimeout(res, 50));
    expect(calls.length).toBe(before);
  });
});
