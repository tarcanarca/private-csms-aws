import type { SQSClient } from '@aws-sdk/client-sqs';
import type { InboundEventEnvelope } from '@csms/contracts';
import { startTestMetrics, startTestTracing } from '@csms/observability/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PublishUnavailableError, SqsInboundPublisher } from './publisher.js';

const envelope = {
  schemaVersion: 1,
  idempotencyKey: 'k',
  stationId: 'CP1',
  ocppVersion: '1.6',
  connectionId: '11111111-1111-4111-8111-111111111111',
  ocppMessageId: 'm1',
  receivedAt: '2026-12-14T10:00:00.000Z',
  eventType: 'StatusNotification',
  payload: { connectorId: 1, status: 'Available', errorCode: 'NoError' },
} as unknown as InboundEventEnvelope;

const h = { m: undefined as ReturnType<typeof startTestMetrics> | undefined, t: undefined as ReturnType<typeof startTestTracing> | undefined };
beforeAll(() => {
  h.t = startTestTracing();
  h.m = startTestMetrics();
});
afterAll(async () => {
  await h.m?.stop();
  await h.t?.stop();
});
beforeEach(async () => {
  await h.m!.reset();
  h.t!.reset();
});

describe('SqsInboundPublisher telemetry', () => {
  it('a failed publish is counted and still surfaces as PublishUnavailableError', async () => {
    const client = { send: async () => { throw new Error('SQS down'); } } as unknown as SQSClient;
    await expect(new SqsInboundPublisher(client, 'http://q/inbound').publish(envelope)).rejects.toBeInstanceOf(PublishUnavailableError);
    expect(await h.m!.total('csms.sqs.enqueue.failures', { queue: 'inbound' })).toBe(1);
    expect(h.t!.spans().find((s) => s.name === 'sqs.publish inbound')?.status.code).toBe(2);
  });

  it('a successful publish is not counted as a failure and carries the trace context as message attributes', async () => {
    let attrs: Record<string, { StringValue?: string }> | undefined;
    const client = { send: async (cmd: { input: { MessageAttributes?: typeof attrs } }) => void (attrs = cmd.input.MessageAttributes) } as unknown as SQSClient;
    await new SqsInboundPublisher(client, 'http://q/inbound').publish(envelope);
    expect(await h.m!.total('csms.sqs.enqueue.failures')).toBe(0);
    expect(attrs?.['traceparent']?.StringValue).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);
    expect(attrs?.['eventType']?.StringValue).toBe('StatusNotification');
  });
});
