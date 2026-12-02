import { createLogger } from '@csms/observability';
import { describe, expect, it } from 'vitest';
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
