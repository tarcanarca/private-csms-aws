import { Writable } from 'node:stream';
import type { ClaimedCommand, InboundEventEnvelope } from '@csms/contracts';
import { InboundEventEnvelopeSchema } from '@csms/contracts';
import { PublishUnavailableError, type InboundPublisher } from '@csms/messaging';
import { createLogger } from '@csms/observability';
import { describe, expect, it, vi } from 'vitest';
import { CommandDelivery } from './command-delivery.js';
import { ControlUnavailableError, type ClaimResult, type ControlPort } from './control-client.js';
import { PendingCalls } from './pending-calls.js';
import type { ConnectionHandle, Subprotocol } from './server.js';

const CONN = '33333333-3333-4333-8333-333333333333';
const COMMAND = '11111111-1111-4111-8111-111111111111';
const ATTEMPT = '22222222-2222-4222-8222-222222222222';
const RAW_TAG = 'SECRETTAG0123';
const NOW = new Date('2030-01-01T00:00:00.000Z');

const startCmd = (o: Partial<ClaimedCommand> = {}): ClaimedCommand => ({
  commandId: COMMAND, attemptId: ATTEMPT, stationId: 'CS-1', commandType: 'RemoteStart', connectorId: 1, evseId: null,
  transactionId: null, idTag: RAW_TAG, remoteStartId: 5, reservation: null, ...o,
});

function setup(opts: { protocol?: Subprotocol; epoch?: number | null; claim?: () => Promise<ClaimResult>; publish?: InboundPublisher['publish']; open?: boolean; timeoutMs?: number } = {}) {
  const logs: string[] = [];
  const logger = createLogger('test', 'trace', new Writable({ write: (c: Buffer, _e, cb) => void (logs.push(c.toString()), cb()) }));
  const sent: string[] = [];
  let open = opts.open ?? true;
  const connection: ConnectionHandle = {
    connectionId: CONN,
    protocol: opts.protocol ?? 'ocpp1.6',
    epoch: opts.epoch === undefined ? 3 : opts.epoch,
    pendingCalls: new PendingCalls(),
    send: (f) => {
      if (!open) throw new Error('Socket is not open');
      sent.push(f);
    },
  };
  const control = {
    claimCommand: vi.fn(opts.claim ?? (async (): Promise<ClaimResult> => ({ kind: 'claimed', command: startCmd(opts.protocol === 'ocpp2.0.1' ? { evseId: 1 } : {}) }))),
    listQueuedCommands: vi.fn(async () => []),
  } as unknown as ControlPort & { claimCommand: ReturnType<typeof vi.fn>; listQueuedCommands: ReturnType<typeof vi.fn> };
  const publisher = { publish: vi.fn(opts.publish ?? (async () => undefined)) };
  let local: ConnectionHandle | undefined = connection;
  const delivery = new CommandDelivery({ getConnection: () => local }, control, publisher, logger, {
    gatewayInstanceId: 'gw-1', commandResponseTimeoutMs: opts.timeoutMs ?? 2_000, clock: () => NOW, publishRetryDelaysMs: [1, 1], newMessageId: () => 'msg-1',
  });
  return {
    delivery, control, publisher, sent, logs, connection,
    close: () => { open = false; connection.pendingCalls.failAll('connection_lost'); },
    drop: () => { local = undefined; },
    reply: (payload: unknown) => connection.pendingCalls.resolveResult('msg-1', payload),
  };
}
const published = (p: { publish: ReturnType<typeof vi.fn> }) => p.publish.mock.calls.map((c) => c[0] as InboundEventEnvelope);

describe('CommandDelivery outcomes', () => {
  it.each([
    ['1.6', 'ocpp1.6' as const, 'RemoteStartTransaction'],
    ['2.0.1', 'ocpp2.0.1' as const, 'RequestStartTransaction'],
  ])('Accepted on %s: registers before sending, publishes a valid envelope', async (version, protocol, action) => {
    const t = setup({ protocol });
    const p = t.delivery.deliver('CS-1', COMMAND);
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    expect(JSON.parse(t.sent[0]!)).toEqual(expect.arrayContaining([2, 'msg-1', action]));
    expect(t.connection.pendingCalls.size).toBe(1);
    t.reply({ status: 'Accepted' });
    await expect(p).resolves.toEqual({ delivered: true, commandId: COMMAND, attemptId: ATTEMPT, outcome: 'Accepted' });
    expect(t.control.claimCommand).toHaveBeenCalledWith(COMMAND, {
      stationId: 'CS-1', connectionId: CONN, connectionEpoch: 3, gatewayInstanceId: 'gw-1', ocppMessageId: 'msg-1',
    });
    const [env] = published(t.publisher);
    expect(InboundEventEnvelopeSchema.parse(env)).toMatchObject({
      schemaVersion: 1, eventType: 'CommandOutcome', idempotencyKey: `${COMMAND}:${ATTEMPT}`, stationId: 'CS-1',
      ocppVersion: version, connectionId: CONN, ocppMessageId: 'msg-1', receivedAt: NOW.toISOString(),
      payload: { commandId: COMMAND, attemptId: ATTEMPT, outcome: 'Accepted', observedAt: NOW.toISOString() },
    });
  });

  it('Rejected', async () => {
    const t = setup();
    const p = t.delivery.deliver('CS-1', COMMAND);
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    t.reply({ status: 'Rejected' });
    await expect(p).resolves.toMatchObject({ delivered: true, outcome: 'Rejected' });
  });

  it('CALLERROR carries the error code only', async () => {
    const t = setup();
    const p = t.delivery.deliver('CS-1', COMMAND);
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    t.connection.pendingCalls.resolveError('msg-1', 'NotSupported', `unsupported for ${RAW_TAG}`);
    await p;
    const [env] = published(t.publisher);
    expect(env!.payload).toMatchObject({ outcome: 'CallError', detail: 'NotSupported' });
    expect(JSON.stringify(env)).not.toContain(RAW_TAG);
  });

  it('a CALLERROR code that is not a plain word is replaced', async () => {
    const t = setup();
    const p = t.delivery.deliver('CS-1', COMMAND);
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    t.connection.pendingCalls.resolveError('msg-1', `x ${RAW_TAG}`, '');
    await p;
    expect(published(t.publisher)[0]!.payload).toMatchObject({ outcome: 'CallError', detail: 'Unknown' });
  });

  it.each([{ status: 'Pending' }, {}, 'junk', { status: 'Accepted', extra: 1 }])('InvalidResponse for %j', async (payload) => {
    const t = setup();
    const p = t.delivery.deliver('CS-1', COMMAND);
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    t.reply(payload);
    await expect(p).resolves.toMatchObject({ outcome: 'InvalidResponse' });
    expect(published(t.publisher)[0]!.payload).toMatchObject({ outcome: 'InvalidResponse', detail: 'schema_violation' });
  });

  it('Timeout, and a late response afterwards is ignored', async () => {
    const t = setup({ timeoutMs: 30 });
    await expect(t.delivery.deliver('CS-1', COMMAND)).resolves.toMatchObject({ delivered: true, outcome: 'Timeout' });
    expect(t.reply({ status: 'Accepted' })).toBe(false);
    expect(published(t.publisher)).toHaveLength(1);
  });

  it('ConnectionLost when the socket closes while pending', async () => {
    const t = setup();
    const p = t.delivery.deliver('CS-1', COMMAND);
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    t.close();
    await expect(p).resolves.toMatchObject({ delivered: true, outcome: 'ConnectionLost' });
  });

  it('CallError not_sent, without sending, when the socket is already closed after the claim; pending is cleaned up', async () => {
    const t = setup({ open: false });
    await expect(t.delivery.deliver('CS-1', COMMAND)).resolves.toMatchObject({ delivered: true, outcome: 'CallError' });
    expect(t.sent).toHaveLength(0);
    expect(published(t.publisher)[0]!.payload).toMatchObject({ outcome: 'CallError', detail: 'not_sent' });
    expect(t.logs.join('')).not.toContain(RAW_TAG);
  });

  it('local validation failure publishes CallError local_validation and sends nothing', async () => {
    const t = setup({ claim: async () => ({ kind: 'claimed', command: startCmd({ idTag: 'X'.repeat(30) }) }) });
    await expect(t.delivery.deliver('CS-1', COMMAND)).resolves.toEqual({ delivered: false, commandId: COMMAND, reason: 'local_validation' });
    expect(t.sent).toHaveLength(0);
    expect(published(t.publisher)[0]!.payload).toMatchObject({ outcome: 'CallError', detail: 'local_validation' });
    expect(t.logs.join('')).not.toContain('X'.repeat(30));
  });
});

describe('CommandDelivery gating', () => {
  it.each(['fenced', 'not_claimable', 'capability_pending'] as const)('%s claim sends and publishes nothing', async (kind) => {
    const t = setup({ claim: async () => ({ kind }) });
    await expect(t.delivery.deliver('CS-1', COMMAND)).resolves.toEqual({ delivered: false, commandId: COMMAND, reason: kind });
    expect(t.sent).toHaveLength(0);
    expect(t.publisher.publish).not.toHaveBeenCalled();
  });
  it('a failed claim call sends nothing', async () => {
    const t = setup({ claim: async () => { throw new ControlUnavailableError('down'); } });
    await expect(t.delivery.deliver('CS-1', COMMAND)).resolves.toMatchObject({ delivered: false, reason: 'control_unavailable' });
    expect(t.sent).toHaveLength(0);
  });
  it('no local connection: nothing claimed', async () => {
    const t = setup();
    t.drop();
    await expect(t.delivery.deliver('CS-1', COMMAND)).resolves.toMatchObject({ delivered: false, reason: 'no_local_connection' });
    expect(t.control.claimCommand).not.toHaveBeenCalled();
  });
  it('no epoch: nothing claimed', async () => {
    const t = setup({ epoch: null });
    await expect(t.delivery.deliver('CS-1', COMMAND)).resolves.toMatchObject({ delivered: false, reason: 'no_epoch' });
    expect(t.control.claimCommand).not.toHaveBeenCalled();
  });
  it('generates message ids of at most 36 characters by default', async () => {
    const t = setup();
    const d = new CommandDelivery({ getConnection: () => t.connection }, t.control, t.publisher, createLogger('t', 'silent'), { gatewayInstanceId: 'g', commandResponseTimeoutMs: 5 });
    await d.deliver('CS-1', COMMAND);
    const id = t.control.claimCommand.mock.calls[0]![1].ocppMessageId as string;
    expect(id.length).toBeGreaterThan(0);
    expect(id.length).toBeLessThanOrEqual(36);
  });
  it('sends one CALL at a time per station', async () => {
    const t = setup();
    const ids = ['msg-1', 'msg-2'];
    const d = new CommandDelivery({ getConnection: () => t.connection }, t.control, t.publisher, createLogger('t', 'silent'), {
      gatewayInstanceId: 'g', commandResponseTimeoutMs: 1000, newMessageId: () => ids.shift()!,
    });
    const a = d.deliver('CS-1', COMMAND);
    const b = d.deliver('CS-1', COMMAND);
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(t.sent).toHaveLength(1);
    t.connection.pendingCalls.resolveResult('msg-1', { status: 'Accepted' });
    await a;
    await vi.waitFor(() => expect(t.sent).toHaveLength(2));
    t.connection.pendingCalls.resolveResult('msg-2', { status: 'Accepted' });
    await b;
  });
});

describe('CommandDelivery publishing', () => {
  it('retries a failed publish and then succeeds', async () => {
    let n = 0;
    const t = setup({ publish: async () => { if (++n < 3) throw new PublishUnavailableError('sqs down'); } });
    const p = t.delivery.deliver('CS-1', COMMAND);
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    t.reply({ status: 'Accepted' });
    await p;
    expect(t.publisher.publish).toHaveBeenCalledTimes(3);
  });
  it('logs an error after the retries are exhausted and does not throw', async () => {
    const t = setup({ publish: async () => { throw new PublishUnavailableError('sqs down'); } });
    const p = t.delivery.deliver('CS-1', COMMAND);
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    t.reply({ status: 'Accepted' });
    await expect(p).resolves.toMatchObject({ delivered: true, outcome: 'Accepted' });
    expect(t.publisher.publish).toHaveBeenCalledTimes(3);
    expect(t.logs.join('')).toMatch(/"level":50.*stale-dispatch sweep/);
  });
});

describe('CommandDelivery logging', () => {
  it('never logs the raw idTag, even from the claim response and outcome paths', async () => {
    const t = setup({ publish: async () => { throw new PublishUnavailableError('sqs down'); } });
    const a = t.delivery.deliver('CS-1', COMMAND);
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    t.connection.pendingCalls.resolveError('msg-1', 'InternalError', `bad ${RAW_TAG}`);
    await a;
    const bad = setup({ claim: async () => ({ kind: 'claimed', command: startCmd({ idTag: RAW_TAG + 'Z'.repeat(20) }) }) });
    await bad.delivery.deliver('CS-1', COMMAND);
    expect(t.logs.join('')).not.toContain(RAW_TAG);
    expect(bad.logs.join('')).not.toContain(RAW_TAG);
    expect(bad.logs.join('')).toMatch(/local validation/);
  });
});

describe('CommandDelivery.deliverQueued', () => {
  it('delivers Queued commands sequentially in creation order', async () => {
    const t = setup({ timeoutMs: 30 });
    const ids = ['aaaaaaaa-1111-4111-8111-111111111111', 'bbbbbbbb-2222-4222-8222-222222222222'];
    t.control.listQueuedCommands.mockResolvedValue([
      { id: ids[1], stationId: 'CS-1', commandType: 'RemoteStart', state: 'Queued', expiresAt: 'x', createdAt: '2030-01-01T00:00:02.000Z' },
      { id: ids[0], stationId: 'CS-1', commandType: 'RemoteStart', state: 'Queued', expiresAt: 'x', createdAt: '2030-01-01T00:00:01.000Z' },
    ]);
    const order: string[] = [];
    t.control.claimCommand.mockImplementation(async (id: string): Promise<ClaimResult> => {
      order.push(id);
      return { kind: 'claimed', command: startCmd({ commandId: id }) };
    });
    const results = await t.delivery.deliverQueued('CS-1'); // each times out after 30 ms, so one after the other
    expect(order).toEqual(ids);
    expect(results.map((r) => r.delivered && r.outcome)).toEqual(['Timeout', 'Timeout']);
  });
  it('stops at the first fenced claim', async () => {
    const t = setup({ claim: async () => ({ kind: 'fenced' }) });
    t.control.listQueuedCommands.mockResolvedValue([
      { id: COMMAND, stationId: 'CS-1', commandType: 'RemoteStart', state: 'Queued', expiresAt: 'x', createdAt: 'a' },
      { id: ATTEMPT, stationId: 'CS-1', commandType: 'RemoteStart', state: 'Queued', expiresAt: 'x', createdAt: 'b' },
    ]);
    expect(await t.delivery.deliverQueued('CS-1')).toHaveLength(1);
    expect(t.control.claimCommand).toHaveBeenCalledTimes(1);
  });
  it('a command waiting for a capability probe does not hold back the next one (ADR 0009 D10)', async () => {
    const t = setup({ timeoutMs: 30 });
    t.control.listQueuedCommands.mockResolvedValue([
      { id: COMMAND, stationId: 'CS-1', commandType: 'ReserveNow', state: 'Queued', expiresAt: 'x', createdAt: 'a' },
      { id: ATTEMPT, stationId: 'CS-1', commandType: 'RemoteStart', state: 'Queued', expiresAt: 'x', createdAt: 'b' },
    ]);
    t.control.claimCommand.mockImplementation(async (id: string): Promise<ClaimResult> =>
      id === COMMAND ? { kind: 'capability_pending' } : { kind: 'claimed', command: startCmd({ commandId: id }) });
    const results = await t.delivery.deliverQueued('CS-1');
    expect(results).toEqual([
      { delivered: false, commandId: COMMAND, reason: 'capability_pending' },
      expect.objectContaining({ delivered: true, commandId: ATTEMPT }),
    ]);
    expect(t.sent).toHaveLength(1); // only the remote start
  });
  it('returns nothing when listing fails', async () => {
    const t = setup();
    t.control.listQueuedCommands.mockRejectedValue(new ControlUnavailableError('down'));
    expect(await t.delivery.deliverQueued('CS-1')).toEqual([]);
  });
});
