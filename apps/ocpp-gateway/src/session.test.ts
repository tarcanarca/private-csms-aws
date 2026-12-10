import type { AuthorizeRequest, BootDecision, BootRequest, InboundEventEnvelope, StartTransactionRequest } from '@csms/contracts';
import { PublishUnavailableError, type InboundPublisher } from '@csms/messaging';
import { createLogger } from '@csms/observability';
import { describe, expect, it, vi } from 'vitest';
import { ControlUnavailableError, type ControlPort } from './control-client.js';
import { Ocpp16Session } from './session.js';

const NOW = new Date('2026-11-19T10:00:00.000Z');
const accepted: BootDecision = { status: 'Accepted', intervalSeconds: 300, serverTime: NOW.toISOString() };

function make(overrides: Partial<ControlPort> = {}, publish: InboundPublisher['publish'] = async () => undefined, onBootAccepted?: () => void) {
  const publisher = { publish: vi.fn(publish) };
  const control = {
    authenticate: vi.fn(async () => true),
    boot: vi.fn(async (_r: BootRequest) => accepted),
    authorize: vi.fn(async (_r: AuthorizeRequest) => ({ status: 'Accepted' as const })),
    startTransaction: vi.fn(async (_r: StartTransactionRequest) => ({ transactionId: 42, authorizationStatus: 'Accepted' as const })),
    ...overrides,
  } as ControlPort & { boot: ReturnType<typeof vi.fn>; authorize: ReturnType<typeof vi.fn>; startTransaction: ReturnType<typeof vi.fn> };
  const session = new Ocpp16Session({
    stationId: 'CP1',
    connectionId: '11111111-1111-4111-8111-111111111111',
    control,
    publisher,
    logger: createLogger('test', 'silent'),
    clock: () => NOW,
    ...(onBootAccepted && { onBootAccepted }),
  });
  return { control, session, publisher };
}
const call = (id: string, action: string, payload: unknown) => JSON.stringify([2, id, action, payload]);
const parse = (s: string | null) => JSON.parse(s ?? 'null') as unknown[];

describe('Ocpp16Session', () => {
  it('maps BootNotification to the canonical request and the decision to a schema-valid CALLRESULT', async () => {
    const { control, session } = make();
    const reply = parse(await session.handleMessage(call('b1', 'BootNotification', { chargePointVendor: 'ACME', chargePointModel: 'Z1', chargeBoxSerialNumber: 'SN9', iccid: '8931' })));
    expect(reply).toEqual([3, 'b1', { status: 'Accepted', currentTime: NOW.toISOString(), interval: 300 }]);
    const sent = control.boot.mock.calls[0]![0] as BootRequest;
    expect(sent).toMatchObject({ stationId: 'CP1', ocppVersion: '1.6', ocppMessageId: 'b1', station: { vendor: 'ACME', model: 'Z1', serialNumber: 'SN9', modemIccid: '8931' } });
  });

  it('answers Heartbeat locally without calling Control', async () => {
    const { control, session } = make();
    const reply = parse(await session.handleMessage(call('h1', 'Heartbeat', {})));
    expect(reply).toEqual([3, 'h1', { currentTime: NOW.toISOString() }]);
    expect(control.boot).not.toHaveBeenCalled();
    expect(control.authenticate).not.toHaveBeenCalled();
  });

  it('does not call Control for schema-invalid Boot payloads', async () => {
    const { control, session } = make();
    const missing = parse(await session.handleMessage(call('1', 'BootNotification', { chargePointVendor: 'ACME' })));
    expect(missing.slice(0, 3)).toEqual([4, '1', 'OccurenceConstraintViolation']);
    const wrongType = parse(await session.handleMessage(call('2', 'BootNotification', { chargePointVendor: 1, chargePointModel: 'Z' })));
    expect(wrongType[2]).toBe('TypeConstraintViolation');
    const tooLong = parse(await session.handleMessage(call('3', 'BootNotification', { chargePointVendor: 'x'.repeat(21), chargePointModel: 'Z' })));
    expect(tooLong[2]).toBe('PropertyConstraintViolation');
    expect(control.boot).not.toHaveBeenCalled();
  });

  it('returns InternalError when Control is unavailable and never fabricates a decision', async () => {
    const { session } = make({ boot: vi.fn(async () => { throw new ControlUnavailableError('down'); }) });
    const reply = parse(await session.handleMessage(call('b', 'BootNotification', { chargePointVendor: 'A', chargePointModel: 'B' })));
    expect(reply.slice(0, 3)).toEqual([4, 'b', 'InternalError']);
  });

  it('turns an unexpected failure into InternalError without leaking details', async () => {
    const { session } = make({ boot: vi.fn(async () => { throw new TypeError('secret detail'); }) });
    const reply = parse(await session.handleMessage(call('b', 'BootNotification', { chargePointVendor: 'A', chargePointModel: 'B' })));
    expect(reply.slice(0, 3)).toEqual([4, 'b', 'InternalError']);
    expect(JSON.stringify(reply)).not.toContain('secret detail');
  });

  it('refuses to send a response that violates the response schema', async () => {
    const { session } = make({ boot: vi.fn(async () => ({ ...accepted, serverTime: 'yesterday-ish' })) });
    const reply = parse(await session.handleMessage(call('b', 'BootNotification', { chargePointVendor: 'A', chargePointModel: 'B' })));
    expect(reply.slice(0, 3)).toEqual([4, 'b', 'InternalError']);
  });

  it('maps negative boot decisions to normal CALLRESULTs and blocks later Heartbeats', async () => {
    const { session } = make({ boot: vi.fn(async () => ({ status: 'Rejected', intervalSeconds: 60, serverTime: NOW.toISOString() }) as BootDecision) });
    const boot = parse(await session.handleMessage(call('b', 'BootNotification', { chargePointVendor: 'A', chargePointModel: 'B' })));
    expect(boot).toEqual([3, 'b', { status: 'Rejected', currentTime: NOW.toISOString(), interval: 60 }]);
    const hb = parse(await session.handleMessage(call('h', 'Heartbeat', {})));
    expect(hb.slice(0, 3)).toEqual([4, 'h', 'SecurityError']);
  });

  it('maps Authorize to the canonical request and the decision to idTagInfo', async () => {
    const { control, session } = make();
    const reply = parse(await session.handleMessage(call('a1', 'Authorize', { idTag: 'TAG1' })));
    expect(reply).toEqual([3, 'a1', { idTagInfo: { status: 'Accepted' } }]);
    expect(control.authorize).toHaveBeenCalledWith({
      stationId: 'CP1', ocppVersion: '1.6', connectionId: '11111111-1111-4111-8111-111111111111', ocppMessageId: 'a1', idTag: 'TAG1',
    });
  });
  it('returns Invalid as a normal CALLRESULT', async () => {
    const { session } = make({ authorize: vi.fn(async () => ({ status: 'Invalid' as const })) });
    expect(parse(await session.handleMessage(call('a', 'Authorize', { idTag: 'X' })))).toEqual([3, 'a', { idTagInfo: { status: 'Invalid' } }]);
  });
  it('returns InternalError for Authorize when Control is unavailable', async () => {
    const { session } = make({ authorize: vi.fn(async () => { throw new ControlUnavailableError('down'); }) });
    expect(parse(await session.handleMessage(call('a', 'Authorize', { idTag: 'X' }))).slice(0, 3)).toEqual([4, 'a', 'InternalError']);
  });
  it('validates Authorize before calling Control', async () => {
    const { control, session } = make();
    expect(parse(await session.handleMessage(call('a', 'Authorize', { idTag: 'x'.repeat(21) })))[2]).toBe('PropertyConstraintViolation');
    expect(parse(await session.handleMessage(call('b', 'Authorize', {})))[2]).toBe('OccurenceConstraintViolation');
    expect(control.authorize).not.toHaveBeenCalled();
  });
  it('answers Authorize with SecurityError after a Rejected boot on this connection', async () => {
    const { control, session } = make({ boot: vi.fn(async () => ({ status: 'Rejected', intervalSeconds: 60, serverTime: NOW.toISOString() }) as BootDecision) });
    await session.handleMessage(call('b', 'BootNotification', { chargePointVendor: 'A', chargePointModel: 'B' }));
    expect(parse(await session.handleMessage(call('a', 'Authorize', { idTag: 'X' }))).slice(0, 3)).toEqual([4, 'a', 'SecurityError']);
    expect(control.authorize).not.toHaveBeenCalled();
  });
  it('maps StartTransaction to the canonical request and the decision to transactionId + idTagInfo', async () => {
    const { control, session } = make();
    const payload = { connectorId: 1, idTag: 'TAG1', meterStart: 1000, timestamp: '2026-12-02T10:00:00Z' };
    const reply = parse(await session.handleMessage(call('s1', 'StartTransaction', payload)));
    expect(reply).toEqual([3, 's1', { transactionId: 42, idTagInfo: { status: 'Accepted' } }]);
    expect(control.startTransaction.mock.calls[0]![0]).toMatchObject({
      stationId: 'CP1', ocppMessageId: 's1', connectorId: 1, idTag: 'TAG1', meterStartWh: 1000, timestamp: '2026-12-02T10:00:00Z',
    });
  });
  it('rejects StartTransaction on connector 0 or with a negative meterStart without calling Control', async () => {
    const { control, session } = make();
    const base = { connectorId: 1, idTag: 'T', meterStart: 0, timestamp: '2026-12-02T10:00:00Z' };
    expect(parse(await session.handleMessage(call('a', 'StartTransaction', { ...base, connectorId: 0 })))[2]).toBe('PropertyConstraintViolation');
    expect(parse(await session.handleMessage(call('b', 'StartTransaction', { ...base, meterStart: -1 })))[2]).toBe('PropertyConstraintViolation');
    expect(control.startTransaction).not.toHaveBeenCalled();
  });
  it('returns InternalError for StartTransaction when Control is unavailable', async () => {
    const { session } = make({ startTransaction: vi.fn(async () => { throw new ControlUnavailableError('down'); }) });
    const payload = { connectorId: 1, idTag: 'T', meterStart: 0, timestamp: '2026-12-02T10:00:00Z' };
    expect(parse(await session.handleMessage(call('s', 'StartTransaction', payload))).slice(0, 3)).toEqual([4, 's', 'InternalError']);
  });
  it('enqueues StatusNotification before acknowledging, with a per-message idempotency key', async () => {
    const { publisher, session } = make();
    const reply = parse(await session.handleMessage(call('st1', 'StatusNotification', { connectorId: 1, errorCode: 'NoError', status: 'Available' })));
    expect(reply).toEqual([3, 'st1', {}]);
    const env = publisher.publish.mock.calls[0]![0] as InboundEventEnvelope;
    expect(env).toMatchObject({
      schemaVersion: 1, eventType: 'StatusNotification', stationId: 'CP1', ocppMessageId: 'st1',
      idempotencyKey: '1.6:CP1:11111111-1111-4111-8111-111111111111:st1:StatusNotification',
      payload: { connectorId: 1, status: 'Available', errorCode: 'NoError' },
    });
  });
  it('maps MeterValues and StopTransaction to envelopes; Stop drops the idTag and replies without idTagInfo', async () => {
    const { publisher, session } = make();
    const mv = { connectorId: 1, transactionId: 7, meterValue: [{ timestamp: '2026-12-02T10:00:00Z', sampledValue: [{ value: '10' }] }] };
    expect(parse(await session.handleMessage(call('m', 'MeterValues', mv)))).toEqual([3, 'm', {}]);
    const stop = { transactionId: 7, meterStop: 2000, timestamp: '2026-12-02T11:00:00Z', idTag: 'RAWSTOPTAG', reason: 'Local' };
    expect(parse(await session.handleMessage(call('s', 'StopTransaction', stop)))).toEqual([3, 's', {}]);
    const [m, s] = publisher.publish.mock.calls.map((c) => c[0] as InboundEventEnvelope);
    expect(m).toMatchObject({ eventType: 'MeterValues', payload: mv });
    expect(s).toMatchObject({ eventType: 'StopTransaction', payload: { transactionId: 7, meterStopWh: 2000, reason: 'Local' } });
    expect(JSON.stringify(s)).not.toContain('RAWSTOPTAG');
  });
  it('answers InternalError and does not acknowledge when the queue is unavailable', async () => {
    const { session } = make({}, async () => { throw new PublishUnavailableError('down'); });
    const reply = parse(await session.handleMessage(call('st', 'StatusNotification', { connectorId: 1, errorCode: 'NoError', status: 'Available' })));
    expect(reply.slice(0, 3)).toEqual([4, 'st', 'InternalError']);
  });
  it('refuses async payloads that pass the OCPP schema but exceed platform limits, without publishing', async () => {
    const { publisher, session } = make();
    const mv = { connectorId: 1, meterValue: [{ timestamp: '2026-12-02T10:00:00Z', sampledValue: [{ value: 'x'.repeat(101) }] }] };
    expect(parse(await session.handleMessage(call('m', 'MeterValues', mv)))[2]).toBe('PropertyConstraintViolation');
    expect(publisher.publish).not.toHaveBeenCalled();
  });
  it('distinguishes known-but-unsupported from unknown actions', async () => {
    const { session } = make();
    expect(parse(await session.handleMessage(call('a', 'DataTransfer', { vendorId: 'x' })))[2]).toBe('NotSupported');
    expect(parse(await session.handleMessage(call('a', 'Teleport', {})))[2]).toBe('NotImplemented');
  });

  it('answers malformed frames with CALLERROR, using id "-1" when no id is usable', async () => {
    const { session } = make();
    expect(parse(await session.handleMessage('not json')).slice(0, 3)).toEqual([4, '-1', 'FormationViolation']);
    expect(parse(await session.handleMessage('[2,"x","Heartbeat"]')).slice(0, 3)).toEqual([4, 'x', 'FormationViolation']);
  });

  it('ignores unsolicited CALLRESULT/CALLERROR frames', async () => {
    const { session } = make();
    expect(await session.handleMessage('[3,"zz",{}]')).toBeNull();
    expect(await session.handleMessage('[4,"zz","GenericError","",{}]')).toBeNull();
  });
});
describe('Ocpp16Session onBootAccepted (ADR 0009 D9)', () => {
  const boot = (id = 'b1') => call(id, 'BootNotification', { chargePointVendor: 'ACME', chargePointModel: 'Z1' });
  it('fires when the boot was Accepted, on every accepted boot', async () => {
    const hook = vi.fn();
    const { session } = make({}, undefined, hook);
    await session.handleMessage(boot('b1'));
    await session.handleMessage(boot('b2'));
    expect(hook).toHaveBeenCalledTimes(2);
  });
  it.each(['Pending', 'Rejected'] as const)('does not fire for a %s boot', async (status) => {
    const hook = vi.fn();
    const { session } = make({ boot: vi.fn(async () => ({ ...accepted, status })) }, undefined, hook);
    await session.handleMessage(boot());
    expect(hook).not.toHaveBeenCalled();
  });
  it('does not fire for other messages, an invalid boot, or when Control is unavailable', async () => {
    const hook = vi.fn();
    const { session } = make({ boot: vi.fn(async () => { throw new ControlUnavailableError('down'); }) }, undefined, hook);
    await session.handleMessage(call('h', 'Heartbeat', {}));
    await session.handleMessage(call('b', 'BootNotification', { chargePointVendor: 'ACME' }));
    await session.handleMessage(boot());
    expect(hook).not.toHaveBeenCalled();
  });
});
