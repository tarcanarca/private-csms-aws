import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  PurgeQueueCommand,
  ReceiveMessageCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { createSqsClient } from '@csms/messaging';

export const SQS_ENDPOINT = process.env['TEST_SQS_ENDPOINT'] ?? 'http://127.0.0.1:9324';
export const SQS_REGION = 'elasticmq';

interface QueueConfig {
  visibilityTimeoutSeconds: number;
  receiveWaitTimeSeconds: number;
  maxReceiveCount: number;
  messageRetentionSeconds: number;
  dlqMessageRetentionSeconds: number;
}
/** Production inbound queue settings (environment parity rule E1, docs/ENVIRONMENTS.md). */
export const INBOUND_QUEUE_CONFIG = JSON.parse(
  readFileSync(new URL('../../infrastructure/config/inbound-queue.json', import.meta.url), 'utf8'),
) as QueueConfig;
/** Production command-work queue settings (Coordinator jobs, ADR 0008; rule E1). */
export const COMMAND_QUEUE_CONFIG = JSON.parse(
  readFileSync(new URL('../../infrastructure/config/command-queue.json', import.meta.url), 'utf8'),
) as QueueConfig;

export interface TestQueue {
  client: SQSClient;
  url: string;
  dlqUrl: string;
  /** Visible + in-flight messages, as reported by the queue. */
  depth(url?: string): Promise<{ visible: number; inFlight: number }>;
  /** Non-destructive peek: receives with visibility 0 so messages stay available. */
  peekDlq(): Promise<string[]>;
  purge(): Promise<void>;
  drop(): Promise<void>;
}

/**
 * Fresh queue + DLQ per test file, configured like production from infrastructure/config/inbound-queue.json (default) or
 * command-queue.json (`config: 'command'`).
 * Fails loudly (does not skip) if ElasticMQ is unreachable.
 *
 * Parity exceptions (rule E1): a random name per test file, so parallel test files do not share messages;
 * retention is sent but ignored by ElasticMQ 1.x; no SSE-SQS (not offered by ElasticMQ).
 *
 * Parity exception (rule E1), opt-in per queue: `maxReceiveCount` may be lowered (production: 5). Use it only in
 * tests that check where a poison message ends up (DLQ routing), not how often it is retried: each extra receive
 * costs one backoff of at least 1 s (SQS visibility is whole seconds). Tests of retry behaviour keep the default.
 */
export async function createTestQueue(
  opts: { config?: 'inbound' | 'command'; maxReceiveCount?: number } = {},
): Promise<TestQueue> {
  const base = opts.config === 'command' ? COMMAND_QUEUE_CONFIG : INBOUND_QUEUE_CONFIG;
  const cfg = { ...base, maxReceiveCount: opts.maxReceiveCount ?? base.maxReceiveCount };
  const client = createSqsClient({ region: SQS_REGION, endpoint: SQS_ENDPOINT });
  const name = `csms-test-${randomBytes(5).toString('hex')}`;
  let dlqUrl: string;
  try {
    dlqUrl = (
      await client.send(
        new CreateQueueCommand({
          QueueName: `${name}-dlq`,
          Attributes: { MessageRetentionPeriod: String(cfg.dlqMessageRetentionSeconds) },
        }),
      )
    ).QueueUrl!;
  } catch (err) {
    throw new Error(`Test SQS (ElasticMQ) unreachable at ${SQS_ENDPOINT}. Run "npm run db:up".`, { cause: err });
  }
  const dlqArn = (
    await client.send(new GetQueueAttributesCommand({ QueueUrl: dlqUrl, AttributeNames: ['QueueArn'] }))
  ).Attributes!['QueueArn']!;
  const url = (
    await client.send(
      new CreateQueueCommand({
        QueueName: name,
        Attributes: {
          VisibilityTimeout: String(cfg.visibilityTimeoutSeconds),
          ReceiveMessageWaitTimeSeconds: String(cfg.receiveWaitTimeSeconds),
          MessageRetentionPeriod: String(cfg.messageRetentionSeconds),
          RedrivePolicy: JSON.stringify({ deadLetterTargetArn: dlqArn, maxReceiveCount: cfg.maxReceiveCount }),
        },
      }),
    )
  ).QueueUrl!;

  return {
    client,
    url,
    dlqUrl,
    async depth(u = url) {
      const a = (
        await client.send(
          new GetQueueAttributesCommand({
            QueueUrl: u,
            AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
          }),
        )
      ).Attributes!;
      return { visible: Number(a['ApproximateNumberOfMessages']), inFlight: Number(a['ApproximateNumberOfMessagesNotVisible']) };
    },
    async peekDlq() {
      const res = await client.send(
        new ReceiveMessageCommand({ QueueUrl: dlqUrl, MaxNumberOfMessages: 10, VisibilityTimeout: 0, WaitTimeSeconds: 0 }),
      );
      return (res.Messages ?? []).map((m) => m.Body ?? '');
    },
    async purge() {
      await client.send(new PurgeQueueCommand({ QueueUrl: url }));
      await client.send(new PurgeQueueCommand({ QueueUrl: dlqUrl }));
    },
    async drop() {
      await client.send(new DeleteQueueCommand({ QueueUrl: url }));
      await client.send(new DeleteQueueCommand({ QueueUrl: dlqUrl }));
      client.destroy();
    },
  };
}
