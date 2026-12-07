// RELIABILITY: Conflicting async input / Async event for an unknown transaction (poison messages reach the DLQ).
import { CreateQueueCommand, DeleteQueueCommand, SendMessageCommand } from '@aws-sdk/client-sqs';
import { MissingRedrivePolicyError, QueueConsumer, assertRedrivePolicy, type HandleResult } from '@csms/messaging';
import { createLogger } from '@csms/observability';
import { describe, expect, it, vi } from 'vitest';
import { INBOUND_QUEUE_CONFIG, createTestQueue } from '../support/sqs.js';

const logger = createLogger('test', 'silent');

describe('QueueConsumer against ElasticMQ configured like production', () => {
  /** Runs one poison message through its own queue (production redrive policy) until it reaches the DLQ. */
  async function runUntilDlq(result: HandleResult) {
    const queue = await createTestQueue();
    const calls: Array<{ at: number; receiveCount: number }> = [];
    const consumer = new QueueConsumer(
      queue.client,
      async (_body, meta) => {
        calls.push({ at: Date.now(), receiveCount: meta.receiveCount });
        return result;
      },
      logger,
      { queueUrl: queue.url, waitTimeSeconds: 1, backoffBaseSeconds: 1, backoffMaxSeconds: 2 },
    );
    await queue.client.send(new SendMessageCommand({ QueueUrl: queue.url, MessageBody: `poison-${result}` }));
    consumer.start();
    try {
      await vi.waitFor(async () => expect(await queue.peekDlq()).toContain(`poison-${result}`), { timeout: 30_000, interval: 250 });
    } finally {
      await consumer.stop();
      await queue.drop();
    }
    return calls;
  }
  // Each case has its own queue, so the two 10 s waits overlap instead of adding up.
  describe.concurrent('a poison message', () => {
    it.each(['reject', 'retry'] as const)(
      'that is always %sed backs off between receives and moves to the DLQ after maxReceiveCount',
      async (result) => {
        const calls = await runUntilDlq(result);
        expect(calls.map((c) => c.receiveCount)).toEqual(
          Array.from({ length: INBOUND_QUEUE_CONFIG.maxReceiveCount }, (_, i) => i + 1),
        );
        // Expected visibility after each failed receive: 1, 2, 2, 2 s (base 1 s, max 2 s). Allow 300 ms of jitter.
        // Growth and the cap are unit tested in packages/messaging (retryVisibilitySeconds); a larger cap only adds waiting here.
        const gaps = calls.slice(1).map((c, i) => c.at - calls[i]!.at);
        [1, 2, 2, 2].forEach((s, i) => expect(gaps[i]).toBeGreaterThanOrEqual(s * 1000 - 300));
      },
      40_000,
    );
    it('assertRedrivePolicy accepts the production-like queue and refuses a queue without a DLQ', async () => {
      const queue = await createTestQueue();
      const bare = (await queue.client.send(new CreateQueueCommand({ QueueName: `csms-test-bare-${Date.now()}` }))).QueueUrl!;
      try {
        expect(await assertRedrivePolicy(queue.client, queue.url)).toMatchObject({ maxReceiveCount: INBOUND_QUEUE_CONFIG.maxReceiveCount });
        await expect(assertRedrivePolicy(queue.client, bare)).rejects.toBeInstanceOf(MissingRedrivePolicyError);
      } finally {
        await queue.client.send(new DeleteQueueCommand({ QueueUrl: bare }));
        await queue.drop();
      }
    });
  });
});
