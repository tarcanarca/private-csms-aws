import type { InternalCommandView } from '@csms/contracts';
import { createLogger } from '@csms/observability';
import { describe, expect, it } from 'vitest';
import { createJobHandler } from './job-handler.js';

const logger = createLogger('test', 'silent');
const ID = '00000000-0000-4000-8000-000000000001';
const body = JSON.stringify({ commandId: ID, stationId: 'CP-1', commandType: 'RemoteStart', createdAt: '2026-01-01T00:00:00.000Z' });
const meta = { messageId: 'm', receiveCount: 1 };
const view = (state: InternalCommandView['state']): InternalCommandView => ({
  id: ID,
  stationId: 'CP-1',
  commandType: 'RemoteStart',
  state,
  expiresAt: '2026-01-01T00:05:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
});
function setup(o: { command?: InternalCommandView | null | Error; lease?: unknown; publish?: Error; receivers?: number; warns?: unknown[]; now?: () => number } = {}) {
  const published: Array<[string, unknown]> = [];
  const handler = createJobHandler({
    control: {
      getCommand: async () => {
        if (o.command instanceof Error) throw o.command;
        return o.command === undefined ? view('Queued') : o.command;
      },
    },
    leases: {
      read: async () => {
        if (o.lease instanceof Error) throw o.lease;
        return (o.lease ?? null) as never;
      },
    },
    wakeups: {
      publish: async (gw, msg) => {
        if (o.publish) throw o.publish;
        published.push([gw, msg]);
        return o.receivers ?? 1;
      },
    },
    logger: o.warns ? ({ ...logger, warn: (x: unknown) => o.warns!.push(x) } as never) : logger,
    ...(o.now && { now: o.now }),
  });
  return { handler, published };
}
const lease = { gatewayInstanceId: 'gw-1', connectionId: 'c', epoch: 3 };

describe('job handler', () => {
  it('rejects an invalid body', async () => {
    expect(await setup().handler('not json', meta)).toBe('reject');
    expect(await setup().handler('{"commandId":"x"}', meta)).toBe('reject');
  });
  it('acks when the command does not exist', async () => {
    expect(await setup({ command: null }).handler(body, meta)).toBe('ack');
  });
  it.each(['Dispatched', 'Acknowledged', 'Completed', 'Rejected', 'Indeterminate', 'Expired', 'Failed'] as const)('acks when the command is %s', async (state) => {
    const s = setup({ command: view(state), lease });
    expect(await s.handler(body, meta)).toBe('ack');
    expect(s.published).toEqual([]);
  });
  it('acks without a lease (reconnect re-query covers it)', async () => {
    const s = setup({ lease: null });
    expect(await s.handler(body, meta)).toBe('ack');
    expect(s.published).toEqual([]);
  });
  it('wakes the owning gateway and retries while the command is Queued', async () => {
    const s = setup({ lease });
    expect(await s.handler(body, meta)).toBe('retry');
    expect(s.published).toEqual([['gw-1', { stationId: 'CP-1', commandId: ID }]]);
  });
  it('retries when Redis is down (lease read or publish)', async () => {
    expect(await setup({ lease: new Error('redis down') }).handler(body, meta)).toBe('retry');
    expect(await setup({ lease, publish: new Error('redis down') }).handler(body, meta)).toBe('retry');
  });
  it('retries when Control is unavailable', async () => {
    expect(await setup({ command: new Error('control answered 503') }).handler(body, meta)).toBe('retry');
  });
  it('warns (throttled per command) and still retries when the wakeup reached no listener', async () => {
    const warns: unknown[] = [];
    let t = 0;
    const s = setup({ lease, receivers: 0, warns, now: () => t });
    expect(await s.handler(body, meta)).toBe('retry');
    expect(await s.handler(body, meta)).toBe('retry');
    expect(warns).toEqual([{ ...meta, commandId: ID, stationId: 'CP-1' }]);
    t = 61_000;
    await s.handler(body, meta);
    expect(warns).toHaveLength(2);
  });
});
