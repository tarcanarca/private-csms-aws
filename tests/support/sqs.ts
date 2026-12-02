import { randomBytes } from 'node:crypto';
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

/** Fresh queue + DLQ per test file. Fails loudly (does not skip) if ElasticMQ is unreachable. */
export async function createTestQueue(opts: { maxReceiveCount?: number; visibilityTimeoutSeconds?: number } = {}): Promise<TestQueue> {
  const client = createSqsClient({ region: SQS_REGION, endpoint: SQS_ENDPOINT });
  const name = `csms-test-${randomBytes(5).toString('hex')}`;
  let dlqUrl: string;
  try {
    dlqUrl = (await client.send(new CreateQueueCommand({ QueueName: `${name}-dlq` }))).QueueUrl!;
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
          VisibilityTimeout: String(opts.visibilityTimeoutSeconds ?? 5),
          RedrivePolicy: JSON.stringify({ deadLetterTargetArn: dlqArn, maxReceiveCount: opts.maxReceiveCount ?? 3 }),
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
