import { Writable } from 'node:stream';
import type { AuthorizeRequest, BootDecision, BootRequest, InboundEventEnvelope } from '@csms/contracts';
import { PublishUnavailableError, type InboundPublisher } from '@csms/messaging';
import { createLogger } from '@csms/observability';
import { startTestMetrics, startTestTracing } from '@csms/observability/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ControlUnavailableError, type ControlPort } from './control-client.js';
import { callMode, classifyReply, errorCategory, isDenied } from './ocpp-call.js';
import { Ocpp16Session } from './session.js';
import { Ocpp201Session } from './session-201.js';

const CONNECTION = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-12-14T10:00:00.000Z');
const accepted: BootDecision = { status: 'Accepted', intervalSeconds: 300, serverTime: NOW.toISOString() };
const timeout = () => new ControlUnavailableError('Control request failed: timed out', { cause: Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }) });
const call = (id: string, action: string, payload: unknown) => JSON.stringify([2, id, action, payload]);

describe('callMode', () => {
  it.each([
    ['BootNotification', {}, 'sync'],
    ['Authorize', {}, 'sync'],
    ['StartTransaction', {}, 'sync'],
    ['TransactionEvent', { eventType: 'Started' }, 'sync'],
    ['TransactionEvent', { eventType: 'Updated' }, 'async'],
    ['TransactionEvent', { eventType: 'Ended' }, 'async'],
    ['StatusNotification', {}, 'async'],
    ['MeterValues', {}, 'async'],
    ['StopTransaction', {}, 'async'],
    ['Heartbeat', {}, 'local'],
  ])('%s %j is %s (architecture section 5)', (action, payload, mode) => {
    expect(callMode(action, payload)).toBe(mode);
  });
});

describe('isDenied: a CALLRESULT whose decision is not Accepted', () => {
  it.each([
    [{ status: 'Accepted', interval: 300 }, false],
    [{ status: 'Rejected' }, true],
    [{ status: 'Pending' }, true],
    [{ idTagInfo: { status: 'Accepted' } }, false],
    [{ idTagInfo: { status: 'Blocked' } }, true],
    [{ idTokenInfo: { status: 'Invalid' } }, true],
    [{ idTokenInfo: { status: 'Accepted' } }, false],
    [{}, false],
    [{ currentTime: 'x' }, false],
    [null, false],
  ])('%j -> %s', (payload, denied) => expect(isDenied(payload)).toBe(denied));
});

describe('classifyReply', () => {
  it('accepted and denied CALLRESULTs', () => {
    expect(classifyReply(JSON.stringify([3, 'a', { status: 'Accepted' }]), undefined)).toEqual({ result: 'accepted' });
    expect(classifyReply(JSON.stringify([3, 'a', { status: 'Rejected' }]), undefined)).toEqual({ result: 'denied' });
  });
  it('a CALLERROR names its category and code; a timeout in the cause chain is a timeout', () => {
    const err = JSON.stringify([4, 'a', 'InternalError', 'x', {}]);
    expect(classifyReply(err, new ControlUnavailableError('down'))).toEqual({ result: 'callerror', category: 'dependency', errorCode: 'InternalError' });
    expect(classifyReply(err, timeout())).toEqual({ result: 'timeout', category: 'dependency', errorCode: 'InternalError' });
    expect(classifyReply(err, new TypeError('secret'))).toEqual({ result: 'callerror', category: 'internal', errorCode: 'InternalError' });
    expect(classifyReply(err, new PublishUnavailableError('sqs'))).toMatchObject({ category: 'dependency' });
  });
  it('an unreadable reply is accepted (nothing says it failed)', () => {
    expect(classifyReply('not json', undefined)).toEqual({ result: 'accepted' });
  });
  it('errorCategory: a station mistake is protocol, not a CSMS failure', () => {
    expect(errorCategory(Object.assign(new Error('x'), { name: 'OcppCallError' }))).toBe('protocol');
  });
});

describe('observed OCPP calls (metrics, span, log)', () => {
  const tracing = { t: undefined as ReturnType<typeof startTestTracing> | undefined };
  const m = { t: undefined as ReturnType<typeof startTestMetrics> | undefined };
  const lines: Array<Record<string, unknown>> = [];
  const logger = createLogger('test', 'debug', new Writable({ write: (c: Buffer, _e, cb) => (lines.push(JSON.parse(c.toString()) as Record<string, unknown>), cb()) }));
  beforeAll(() => {
    tracing.t = startTestTracing();
    m.t = startTestMetrics();
  });
  afterAll(async () => {
    await m.t?.stop();
    await tracing.t?.stop();
  });
  beforeEach(async () => {
    await m.t!.reset();
    tracing.t!.reset();
    lines.length = 0;
  });

  function make16(control: Partial<ControlPort> = {}, publish: InboundPublisher['publish'] = async () => undefined) {
    const full = {
      authenticate: async () => true,
      boot: async (_r: BootRequest) => accepted,
      authorize: async (_r: AuthorizeRequest) => ({ status: 'Accepted' as const }),
      ...control,
    } as ControlPort;
    return new Ocpp16Session({ stationId: 'CP1', connectionId: CONNECTION, control: full, publisher: { publish: vi.fn(publish) }, logger, clock: () => NOW });
  }
  const total = (labels: Record<string, string>) => m.t!.total('csms.ocpp.call.total', labels);

  it('an accepted Boot: counter, duration, span attributes and one completed line', async () => {
    await make16().handleMessage(call('b1', 'BootNotification', { chargePointVendor: 'A', chargePointModel: 'B' }));
    expect(await total({ messageType: 'BootNotification', ocppVersion: '1.6', mode: 'sync', result: 'accepted' })).toBe(1);
    const dur = (await m.t!.read('csms.ocpp.call.duration'))[0]!;
    expect(dur.value).toBe(1);
    expect(dur.labels).toEqual({ messageType: 'BootNotification', ocppVersion: '1.6', mode: 'sync', result: 'accepted' });
    const span = tracing.t!.spans().find((s) => s.name === 'ocpp.call BootNotification')!;
    expect(span.attributes).toMatchObject({ 'ocpp.result': 'accepted', 'csms.station_id': 'CP1' });
    expect(lines.filter((l) => l['event'] === 'ocpp.call.completed')).toHaveLength(1);
    expect(lines.find((l) => l['event'] === 'ocpp.call.completed')).toMatchObject({ messageType: 'BootNotification', result: 'accepted' });
    expect(typeof lines.find((l) => l['event'] === 'ocpp.call.completed')?.['durationMs']).toBe('number');
  });

  it('a rejected Boot is denied, not an error', async () => {
    await make16({ boot: async () => ({ ...accepted, status: 'Rejected' }) }).handleMessage(call('b1', 'BootNotification', { chargePointVendor: 'A', chargePointModel: 'B' }));
    expect(await total({ messageType: 'BootNotification', result: 'denied' })).toBe(1);
    expect(await total({ result: 'callerror' })).toBe(0);
  });

  it('Control timing out is a timeout in the dependency category, logged as a warning', async () => {
    await make16({ authorize: async () => { throw timeout(); } }).handleMessage(call('a1', 'Authorize', { idTag: 'RAW-TAG-1' }));
    expect(await total({ messageType: 'Authorize', mode: 'sync', result: 'timeout', category: 'dependency' })).toBe(1);
    const failed = lines.find((l) => l['event'] === 'ocpp.call.failed')!;
    expect(failed).toMatchObject({ level: 40, category: 'dependency', errorCode: 'InternalError', messageType: 'Authorize' });
    expect(JSON.stringify(lines)).not.toContain('RAW-TAG-1');
    expect(tracing.t!.spans().find((s) => s.name === 'ocpp.call Authorize')!.status.code).toBe(2);
  });

  it('a queue failure on an async call is a dependency CALLERROR', async () => {
    await make16({}, async () => { throw new PublishUnavailableError('sqs down'); }).handleMessage(
      call('s1', 'StatusNotification', { connectorId: 1, errorCode: 'NoError', status: 'Available', timestamp: NOW.toISOString() }),
    );
    expect(await total({ messageType: 'StatusNotification', mode: 'async', result: 'callerror', category: 'dependency' })).toBe(1);
  });

  it('a schema-invalid frame is the station\'s mistake: callerror in the protocol category, logged at info', async () => {
    await make16().handleMessage(call('1', 'BootNotification', { chargePointVendor: 'ACME' }));
    expect(await total({ result: 'callerror', category: 'protocol' })).toBe(1);
    expect(lines.find((l) => l['event'] === 'ocpp.call.failed')).toMatchObject({ level: 30, category: 'protocol' });
  });

  it('a made-up action name never becomes a label or a span name', async () => {
    await make16().handleMessage(call('x', 'Attacker-0001-xyz', {}));
    const points = await m.t!.read('csms.ocpp.call.total');
    expect(points.map((p) => p.labels['messageType'])).toEqual(['Unsupported']);
    expect(tracing.t!.spans().map((s) => s.name)).toEqual(['ocpp.call Unsupported']);
  });

  it('Heartbeat is local and logged at debug', async () => {
    await make16().handleMessage(call('h', 'Heartbeat', {}));
    expect(await total({ messageType: 'Heartbeat', mode: 'local', result: 'accepted' })).toBe(1);
    expect(lines.find((l) => l['event'] === 'ocpp.call.completed')).toMatchObject({ level: 20 });
  });

  it('OCPP 2.0.1: version label, and TransactionEvent Started is sync while Updated is async', async () => {
    const session = new Ocpp201Session({
      stationId: 'CP2',
      connectionId: CONNECTION,
      control: { authenticate: async () => true, transactionEventStarted: async () => ({ idTokenInfo: { status: 'Accepted' } }) } as unknown as ControlPort,
      publisher: { publish: async (_e: InboundEventEnvelope) => undefined },
      logger,
      clock: () => NOW,
    });
    const base = { timestamp: NOW.toISOString(), triggerReason: 'Authorized', seqNo: 0, transactionInfo: { transactionId: 'tx-1' } };
    await session.handleMessage(call('t1', 'TransactionEvent', { ...base, eventType: 'Started' }));
    await session.handleMessage(call('t2', 'TransactionEvent', { ...base, seqNo: 1, eventType: 'Updated' }));
    const points = await m.t!.read('csms.ocpp.call.total');
    const modes = points.filter((p) => p.labels['messageType'] === 'TransactionEvent').map((p) => `${p.labels['ocppVersion']}:${p.labels['mode']}`);
    expect(new Set(modes)).toEqual(new Set(['2.0.1:sync', '2.0.1:async']));
  });
});
