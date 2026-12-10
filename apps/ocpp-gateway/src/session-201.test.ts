import type { AuthorizeRequest, BootDecision, BootRequest, StartTransactionRequest, TransactionEventStartedRequest } from '@csms/contracts';
import { PublishUnavailableError } from '@csms/messaging';
import { createLogger } from '@csms/observability';
import { describe, expect, it, vi } from 'vitest';
import { ControlUnavailableError, type ControlPort } from './control-client.js';
import { selectSubprotocol } from './server.js';
import { Ocpp201Session } from './session-201.js';

const NOW = new Date('2026-12-04T10:00:00.000Z');
const accepted: BootDecision = { status: 'Accepted', intervalSeconds: 300, serverTime: NOW.toISOString() };
const BOOT = { reason: 'PowerUp', chargingStation: { vendorName: 'ACME', model: 'Z2', serialNumber: 'SN9', modem: { iccid: '8931', imsi: '2401' } } };

function make(overrides: Partial<ControlPort> = {}, onBootAccepted?: () => void) {
  const publisher = { publish: vi.fn(async () => undefined) };
  const control = {
    authenticate: vi.fn(async () => true),
    boot: vi.fn(async (_r: BootRequest) => accepted),
    authorize: vi.fn(async (_r: AuthorizeRequest) => ({ status: 'Accepted' as const })),
    startTransaction: vi.fn(async (_r: StartTransactionRequest) => ({ transactionId: 1, authorizationStatus: 'Accepted' as const })),
    transactionEventStarted: vi.fn(async (_r: TransactionEventStartedRequest) => ({ authorizationStatus: 'Accepted' as const })),
    ...overrides,
  } as ControlPort & { boot: ReturnType<typeof vi.fn>; authorize: ReturnType<typeof vi.fn>; transactionEventStarted: ReturnType<typeof vi.fn> };
  const session = new Ocpp201Session({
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

describe('selectSubprotocol (ADR 0007 T1)', () => {
  it('picks the first supported subprotocol in the station order', () => {
    expect(selectSubprotocol(['ocpp2.0.1', 'ocpp1.6'])).toBe('ocpp2.0.1');
    expect(selectSubprotocol(['ocpp1.6', 'ocpp2.0.1'])).toBe('ocpp1.6');
    expect(selectSubprotocol(['ocpp2.1', 'ocpp2.0.1'])).toBe('ocpp2.0.1');
    expect(selectSubprotocol(['ocpp2.1', ''])).toBeNull();
    expect(selectSubprotocol(new Set(['ocpp2.0.1']))).toBe('ocpp2.0.1');
  });
});

describe('Ocpp201Session', () => {
  it('maps BootNotification to the canonical request and the decision to a schema-valid CALLRESULT', async () => {
    const { control, session } = make();
    const reply = parse(await session.handleMessage(call('b1', 'BootNotification', BOOT)));
    expect(reply).toEqual([3, 'b1', { status: 'Accepted', currentTime: NOW.toISOString(), interval: 300 }]);
    expect(control.boot.mock.calls[0]![0]).toMatchObject({
      stationId: 'CP1', ocppVersion: '2.0.1', ocppMessageId: 'b1',
      station: { vendor: 'ACME', model: 'Z2', serialNumber: 'SN9', modemIccid: '8931', modemImsi: '2401' },
      protocolPayload: { reason: 'PowerUp' },
    });
  });

  it('answers Heartbeat locally', async () => {
    const { control, session } = make();
    expect(parse(await session.handleMessage(call('h', 'Heartbeat', {})))).toEqual([3, 'h', { currentTime: NOW.toISOString() }]);
    expect(control.boot).not.toHaveBeenCalled();
  });

  it('uses 2.0.1 error codes for schema and framing violations', async () => {
    const { control, session } = make();
    expect(parse(await session.handleMessage(call('1', 'BootNotification', { reason: 'PowerUp' })))[2]).toBe('OccurrenceConstraintViolation');
    expect(parse(await session.handleMessage('[2,"x"')).slice(0, 3)).toEqual([4, '-1', 'FormatViolation']);
    expect(parse(await session.handleMessage('[7,"x","y",{}]'))[2]).toBe('MessageTypeNotSupported');
    expect(parse(await session.handleMessage(call('2', 'NotifyEvent', {})))[2]).toBe('NotSupported');
    expect(parse(await session.handleMessage(call('3', 'StartTransaction', {})))[2]).toBe('NotImplemented');
    expect(control.boot).not.toHaveBeenCalled();
  });

  it('blocks every action except BootNotification after a Rejected boot (ADR 0001 A3)', async () => {
    const { session } = make({ boot: vi.fn(async () => ({ ...accepted, status: 'Rejected' as const, intervalSeconds: 60 })) });
    expect(parse(await session.handleMessage(call('b', 'BootNotification', BOOT)))[2]).toMatchObject({ status: 'Rejected', interval: 60 });
    expect(parse(await session.handleMessage(call('h', 'Heartbeat', {})))[2]).toBe('SecurityError');
    expect(parse(await session.handleMessage(call('a', 'Authorize', { idToken: { idToken: 'T', type: 'ISO14443' } })))[2]).toBe('SecurityError');
  });

  it('sends Authorize with the token type and answers idTokenInfo', async () => {
    const { control, session } = make({ authorize: vi.fn(async () => ({ status: 'Invalid' as const })) });
    const reply = parse(await session.handleMessage(call('a', 'Authorize', { idToken: { idToken: 'demotag001', type: 'KeyCode' } })));
    expect(reply).toEqual([3, 'a', { idTokenInfo: { status: 'Invalid' } }]);
    expect(control.authorize.mock.calls[0]![0]).toMatchObject({ ocppVersion: '2.0.1', idTag: 'demotag001', idTokenType: 'KeyCode' });
  });

  it('returns InternalError when Control is unavailable', async () => {
    const { session } = make({ authorize: vi.fn(async () => { throw new ControlUnavailableError('down'); }) });
    const reply = parse(await session.handleMessage(call('a', 'Authorize', { idToken: { idToken: 'T', type: 'ISO14443' } })));
    expect(reply.slice(0, 3)).toEqual([4, 'a', 'InternalError']);
  });

  it('enqueues StatusNotification and MeterValues before acknowledging (ADR 0007 T11)', async () => {
    const { session, publisher } = make();
    const status = { timestamp: '2026-12-04T10:00:00Z', connectorStatus: 'Occupied', evseId: 1, connectorId: 2 };
    expect(parse(await session.handleMessage(call('s', 'StatusNotification', status)))).toEqual([3, 's', {}]);
    const mv = { evseId: 1, meterValue: [{ timestamp: '2026-12-04T10:00:00Z', sampledValue: [{ value: 3, unitOfMeasure: { unit: 'Wh', multiplier: 3 } }] }] };
    expect(parse(await session.handleMessage(call('m', 'MeterValues', mv)))).toEqual([3, 'm', {}]);
    const [a, b] = publisher.publish.mock.calls.map((c) => (c as unknown[])[0]);
    expect(a).toMatchObject({ ocppVersion: '2.0.1', eventType: 'EvseStatusNotification', idempotencyKey: expect.stringMatching(/^2\.0\.1:CP1:/), payload: status });
    expect(b).toMatchObject({ eventType: 'EvseMeterValues', payload: { evseId: 1, meterValue: [{ sampledValue: [{ value: '3000', unit: 'Wh' }] }] } });
  });

  const STARTED = {
    eventType: 'Started', timestamp: '2026-12-04T10:00:00Z', triggerReason: 'Authorized', seqNo: 0,
    transactionInfo: { transactionId: 'tx-1' }, evse: { id: 1, connectorId: 1 }, idToken: { idToken: 'rawtag', type: 'ISO14443' },
    meterValue: [{ timestamp: '2026-12-04T10:00:00Z', sampledValue: [{ value: 1.2, unitOfMeasure: { unit: 'kWh' } }] }],
  };

  it('sends TransactionEvent Started synchronously and answers idTokenInfo (ADR 0007 T8)', async () => {
    const { control, session, publisher } = make();
    expect(parse(await session.handleMessage(call('t', 'TransactionEvent', STARTED)))).toEqual([3, 't', { idTokenInfo: { status: 'Accepted' } }]);
    expect(control.transactionEventStarted.mock.calls[0]![0]).toMatchObject({
      ocppVersion: '2.0.1', transactionId: 'tx-1', seqNo: 0, evseId: 1, connectorId: 1, idToken: { idToken: 'rawtag', type: 'ISO14443' },
      meterValue: [{ sampledValue: [{ value: '1.2', unit: 'kWh' }] }],
    });
    expect(publisher.publish).not.toHaveBeenCalled();
  });

  it('answers {} for a Started without idToken', async () => {
    const { session } = make({ transactionEventStarted: vi.fn(async () => ({ authorizationStatus: null })) });
    const noToken: Record<string, unknown> = { ...STARTED };
    delete noToken['idToken'];
    expect(parse(await session.handleMessage(call('t', 'TransactionEvent', noToken)))).toEqual([3, 't', {}]);
  });

  it('returns InternalError when Control cannot confirm the Started', async () => {
    const { session } = make({ transactionEventStarted: vi.fn(async () => { throw new ControlUnavailableError('timeout'); }) });
    expect(parse(await session.handleMessage(call('t', 'TransactionEvent', STARTED))).slice(0, 3)).toEqual([4, 't', 'InternalError']);
  });

  it('refuses a Started that exceeds platform limits without calling Control', async () => {
    const { session, control } = make();
    const many = { ...STARTED, meterValue: Array.from({ length: 101 }, () => STARTED.meterValue[0]) };
    expect(parse(await session.handleMessage(call('t', 'TransactionEvent', many)))[2]).toBe('PropertyConstraintViolation');
    expect(control.transactionEventStarted).not.toHaveBeenCalled();
  });

  it('enqueues Updated/Ended without the idToken and answers {} (ADR 0007 F1: no late authorization)', async () => {
    const { session, publisher, control } = make();
    const updated = { ...STARTED, eventType: 'Updated', seqNo: 1, triggerReason: 'Authorized' };
    expect(parse(await session.handleMessage(call('u', 'TransactionEvent', updated)))).toEqual([3, 'u', {}]);
    const env = (publisher.publish.mock.calls[0] as unknown[])[0];
    expect(env).toMatchObject({ eventType: 'TransactionEvent', payload: { eventType: 'Updated', transactionId: 'tx-1', seqNo: 1 } });
    expect(JSON.stringify(env)).not.toContain('rawtag');
    expect(control.transactionEventStarted).not.toHaveBeenCalled();
  });

  it('does not acknowledge an async event when the queue is unavailable', async () => {
    const { session } = make();
    (session as unknown as { opts: { publisher: { publish: () => Promise<void> } } }).opts.publisher.publish = async () => {
      throw new PublishUnavailableError('down');
    };
    const ended = { ...STARTED, eventType: 'Ended', seqNo: 2, triggerReason: 'EVCommunicationLost' };
    expect(parse(await session.handleMessage(call('e', 'TransactionEvent', ended))).slice(0, 3)).toEqual([4, 'e', 'InternalError']);
  });
});
describe('Ocpp201Session onBootAccepted (ADR 0009 D9)', () => {
  it('fires when the boot was Accepted, and not for Pending, Rejected, an invalid boot or other messages', async () => {
    const hook = vi.fn();
    await make({}, hook).session.handleMessage(call('b1', 'BootNotification', BOOT));
    expect(hook).toHaveBeenCalledTimes(1);
    for (const status of ['Pending', 'Rejected'] as const) {
      const h = vi.fn();
      const { session } = make({ boot: vi.fn(async () => ({ ...accepted, status })) }, h);
      await session.handleMessage(call('b', 'BootNotification', BOOT));
      expect(h).not.toHaveBeenCalled();
    }
    const h = vi.fn();
    const { session } = make({}, h);
    await session.handleMessage(call('b', 'BootNotification', { reason: 'PowerUp' }));
    await session.handleMessage(call('h', 'Heartbeat', {}));
    expect(h).not.toHaveBeenCalled();
  });
});
