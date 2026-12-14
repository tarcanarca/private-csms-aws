import { SendMessageCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { InboundEventEnvelope } from '@csms/contracts';
import { SpanKind, createCounter, withSpan } from '@csms/observability';
import { traceMessageAttributes } from './trace.js';

/** Port the gateway uses to hand an async OCPP message to the durable queue. */
export interface InboundPublisher {
  /** Resolves only after SQS accepted the message. Throws PublishUnavailableError otherwise. */
  publish(envelope: InboundEventEnvelope): Promise<void>;
}

/** The case where the gateway refuses to acknowledge an async OCPP message (architecture section 5). */
const enqueueFailures = createCounter('csms.sqs.enqueue.failures', 'SQS publishes that failed or timed out');

export class PublishUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PublishUnavailableError';
  }
}

export class SqsInboundPublisher implements InboundPublisher {
  constructor(
    private readonly client: SQSClient,
    private readonly queueUrl: string,
    private readonly timeoutMs = 3_000,
  ) {}

  async publish(envelope: InboundEventEnvelope): Promise<void> {
    try {
      // The PRODUCER span is the parent of the consumer's span, so one trace covers send and processing.
      await withSpan(
        'sqs.publish inbound',
        { kind: SpanKind.PRODUCER, attributes: { 'messaging.system': 'aws_sqs', 'messaging.operation.type': 'publish', 'csms.event_type': envelope.eventType } },
        () =>
          this.client.send(
            new SendMessageCommand({
              QueueUrl: this.queueUrl,
              MessageBody: JSON.stringify(envelope),
              MessageAttributes: {
                eventType: { DataType: 'String', StringValue: envelope.eventType },
                stationId: { DataType: 'String', StringValue: envelope.stationId },
                ...traceMessageAttributes(),
              },
            }),
            { abortSignal: AbortSignal.timeout(this.timeoutMs) },
          ),
      );
    } catch (err) {
      enqueueFailures.add(1, { queue: 'inbound' });
      throw new PublishUnavailableError(`SQS publish failed: ${(err as Error).message}`, { cause: err });
    }
  }
}
