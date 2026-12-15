import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  type Message,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { SpanKind, markSpanError, withSpan, type Logger } from '@csms/observability';
import { TRACE_ATTRIBUTE_NAMES, contextFromMessageAttributes } from './trace.js';

/**
 * What to do with a message after handling it:
 * - `ack`: processed (or a known duplicate). Delete it.
 * - `retry`: transient failure. Keep it, hide it for a backoff that grows with the receive count.
 * - `reject`: permanent failure. Same backoff as `retry`, so a poison message never spins in a hot
 *   loop against Control; the queue's redrive policy moves it to the DLQ after maxReceiveCount
 *   receives. The two results differ only in how they are logged.
 */
export type HandleResult = 'ack' | 'retry' | 'reject';

export interface MessageMeta {
  messageId: string;
  receiveCount: number;
}

export type MessageHandler = (body: string, meta: MessageMeta) => Promise<HandleResult>;

export interface QueueConsumerOptions {
  queueUrl: string;
  /** Long-poll wait (SQS maximum 20 s). */
  waitTimeSeconds?: number;
  /** Messages per receive (SQS maximum 10). */
  batchSize?: number;
  /** Messages handled at the same time. */
  concurrency?: number;
  /** Retry visibility: min(base * 2^(receiveCount-1), max) seconds. */
  backoffBaseSeconds?: number;
  backoffMaxSeconds?: number;
}

export function retryVisibilitySeconds(receiveCount: number, base: number, max: number): number {
  const n = Math.max(1, receiveCount);
  return Math.min(max, base * 2 ** Math.min(n - 1, 20));
}

/**
 * Long-polling SQS consumer with bounded concurrency. A message is deleted only after the handler
 * returned `ack`; a crash at any point leaves it on the queue to be redelivered (at-least-once).
 */
export class QueueConsumer {
  private running = false;
  private inFlight = 0;
  private readonly idle = new Set<() => void>();
  private loop: Promise<void> | undefined;
  private readonly o: Required<QueueConsumerOptions>;

  constructor(
    private readonly client: SQSClient,
    private readonly handler: MessageHandler,
    private readonly logger: Logger,
    opts: QueueConsumerOptions,
  ) {
    this.o = {
      waitTimeSeconds: 20,
      batchSize: 10,
      concurrency: 10,
      backoffBaseSeconds: 2,
      backoffMaxSeconds: 300,
      ...opts,
    };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = this.run();
  }

  /**
   * Stop receiving, then wait for messages already being handled. Takes up to waitTimeSeconds longer:
   * the last long poll is allowed to finish instead of being aborted, because the queue may still hand
   * messages to an abandoned poll and hide them for the full visibility timeout. Messages that poll
   * returns are released at once (visibility 0) for another consumer.
   */
  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
    while (this.inFlight > 0) await new Promise<void>((r) => this.idle.add(r));
  }

  private async run(): Promise<void> {
    while (this.running) {
      const free = this.o.concurrency - this.inFlight;
      if (free <= 0) {
        await new Promise<void>((r) => this.idle.add(r));
        continue;
      }
      let messages: Message[];
      try {
        const res = await this.client.send(
          new ReceiveMessageCommand({
            QueueUrl: this.o.queueUrl,
            MaxNumberOfMessages: Math.min(this.o.batchSize, free),
            WaitTimeSeconds: this.o.waitTimeSeconds,
            MessageSystemAttributeNames: ['ApproximateReceiveCount'],
            MessageAttributeNames: [...TRACE_ATTRIBUTE_NAMES],
          }),
        );
        messages = res.Messages ?? [];
        if (!this.running) {
          await this.release(messages);
          break;
        }
      } catch (err) {
        if (!this.running) break;
        this.logger.warn({ err: (err as Error).message }, 'receive failed; backing off');
        await new Promise((r) => setTimeout(r, 1_000));
        continue;
      }
      for (const m of messages) {
        this.inFlight++;
        void this.handle(m).finally(() => {
          this.inFlight--;
          for (const r of this.idle) r();
          this.idle.clear();
        });
      }
    }
  }

  private async release(messages: Message[]): Promise<void> {
    await Promise.all(
      messages.map((m) =>
        this.client
          .send(new ChangeMessageVisibilityCommand({ QueueUrl: this.o.queueUrl, ReceiptHandle: m.ReceiptHandle, VisibilityTimeout: 0 }))
          .catch((err: unknown) => this.logger.warn({ messageId: m.MessageId, err: (err as Error).message }, 'could not release message on stop')),
      ),
    );
  }

  private async handle(m: Message): Promise<void> {
    const receiveCount = Number(m.Attributes?.ApproximateReceiveCount ?? '1');
    const meta: MessageMeta = { messageId: m.MessageId ?? '', receiveCount };
    let result: HandleResult;
    try {
      // Continue the sender's trace. Handler logs carry its traceId and correlationId (logger mixin).
      result = await withSpan(
        'sqs.process',
        {
          kind: SpanKind.CONSUMER,
          parent: contextFromMessageAttributes(m.MessageAttributes),
          attributes: { 'messaging.system': 'aws_sqs', 'messaging.operation.type': 'process', 'messaging.message.id': meta.messageId, 'csms.receive_count': receiveCount },
        },
        async (span) => {
          const r = await this.handler(m.Body ?? '', meta);
          span.setAttribute('csms.handle_result', r);
          // `retry` is routine (the job handler retries on purpose while it waits for a claim); only `reject` is a failure.
          if (r === 'reject') markSpanError(span, 'message rejected');
          return r;
        },
      );
    } catch (err) {
      this.logger.error({ ...meta, err }, 'handler threw; will retry');
      result = 'retry';
    }
    try {
      if (result === 'ack') {
        await this.client.send(new DeleteMessageCommand({ QueueUrl: this.o.queueUrl, ReceiptHandle: m.ReceiptHandle }));
      } else {
        const seconds = retryVisibilitySeconds(receiveCount, this.o.backoffBaseSeconds, this.o.backoffMaxSeconds);
        await this.client.send(
          new ChangeMessageVisibilityCommand({
            QueueUrl: this.o.queueUrl,
            ReceiptHandle: m.ReceiptHandle,
            VisibilityTimeout: seconds,
          }),
        );
        const level = result === 'reject' ? 'error' : 'warn';
        this.logger[level](
          { ...meta, result, visibilitySeconds: seconds },
          result === 'reject' ? 'message rejected; it moves to the DLQ after maxReceiveCount receives' : 'message not processed; will retry',
        );
      }
    } catch (err) {
      // Delete or visibility change failed: the message reappears after the queue's visibility timeout.
      this.logger.warn({ ...meta, result, err: (err as Error).message }, 'could not settle message');
    }
  }
}

export class MissingRedrivePolicyError extends Error {
  constructor(queueUrl: string) {
    super(
      `Queue ${queueUrl} has no RedrivePolicy (dead-letter queue). Without it a message that keeps failing is ` +
        'redelivered forever. Configure the queue like production (see infrastructure/config/inbound-queue.json).',
    );
    this.name = 'MissingRedrivePolicyError';
  }
}

/**
 * Fail fast when the queue has no dead-letter queue. The consumer relies on the redrive policy to stop
 * redelivering messages it rejects or cannot process (ADR 0006 Q4).
 */
export async function assertRedrivePolicy(
  client: SQSClient,
  queueUrl: string,
): Promise<{ deadLetterTargetArn: string; maxReceiveCount: number }> {
  const res = await client.send(new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['RedrivePolicy'] }));
  const raw = res.Attributes?.['RedrivePolicy'];
  if (!raw) throw new MissingRedrivePolicyError(queueUrl);
  const policy = JSON.parse(raw) as { deadLetterTargetArn?: string; maxReceiveCount?: number | string };
  const maxReceiveCount = Number(policy.maxReceiveCount);
  if (!policy.deadLetterTargetArn || !Number.isInteger(maxReceiveCount) || maxReceiveCount < 1) {
    throw new MissingRedrivePolicyError(queueUrl);
  }
  return { deadLetterTargetArn: policy.deadLetterTargetArn, maxReceiveCount };
}
