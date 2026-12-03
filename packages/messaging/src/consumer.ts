import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  type Message,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import type { Logger } from '@csms/observability';

/**
 * What to do with a message after handling it:
 * - `ack`: processed (or a known duplicate). Delete it.
 * - `retry`: transient failure. Keep it, hide it for a backoff that grows with the receive count.
 * - `reject`: permanent failure. Keep it and make it visible again at once, so the redrive policy
 *   moves it to the DLQ after maxReceiveCount receives instead of after maxReceiveCount backoffs.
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
  private abort: AbortController | undefined;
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

  /** Stop receiving, then wait for messages already being handled. */
  async stop(): Promise<void> {
    this.running = false;
    this.abort?.abort();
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
        this.abort = new AbortController();
        const res = await this.client.send(
          new ReceiveMessageCommand({
            QueueUrl: this.o.queueUrl,
            MaxNumberOfMessages: Math.min(this.o.batchSize, free),
            WaitTimeSeconds: this.o.waitTimeSeconds,
            MessageSystemAttributeNames: ['ApproximateReceiveCount'],
          }),
          { abortSignal: this.abort.signal },
        );
        messages = res.Messages ?? [];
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

  private async handle(m: Message): Promise<void> {
    const receiveCount = Number(m.Attributes?.ApproximateReceiveCount ?? '1');
    const meta: MessageMeta = { messageId: m.MessageId ?? '', receiveCount };
    let result: HandleResult;
    try {
      result = await this.handler(m.Body ?? '', meta);
    } catch (err) {
      this.logger.error({ ...meta, err }, 'handler threw; will retry');
      result = 'retry';
    }
    try {
      if (result === 'ack') {
        await this.client.send(new DeleteMessageCommand({ QueueUrl: this.o.queueUrl, ReceiptHandle: m.ReceiptHandle }));
      } else {
        const seconds =
          result === 'reject' ? 0 : retryVisibilitySeconds(receiveCount, this.o.backoffBaseSeconds, this.o.backoffMaxSeconds);
        await this.client.send(
          new ChangeMessageVisibilityCommand({
            QueueUrl: this.o.queueUrl,
            ReceiptHandle: m.ReceiptHandle,
            VisibilityTimeout: seconds,
          }),
        );
        this.logger.warn({ ...meta, result, visibilitySeconds: seconds }, 'message not processed');
      }
    } catch (err) {
      // Delete or visibility change failed: the message reappears after the queue's visibility timeout.
      this.logger.warn({ ...meta, result, err: (err as Error).message }, 'could not settle message');
    }
  }
}
