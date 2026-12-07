import { describe, expect, it } from 'vitest';
import {
  OutboundPayloadError,
  parseFrame,
  parseRemoteStartResponse,
  parseRemoteStopResponse,
  serializeCall,
  validateRemoteStartRequest,
  validateRemoteStopRequest,
} from '@csms/ocpp-1.6';

describe('OCPP 1.6 outbound frames (golden)', () => {
  it('RemoteStartTransaction CALL', () => {
    const payload = { idTag: 'ABC123', connectorId: 1 };
    validateRemoteStartRequest(payload);
    expect(serializeCall('msg-1', 'RemoteStartTransaction', payload)).toBe(
      '[2,"msg-1","RemoteStartTransaction",{"idTag":"ABC123","connectorId":1}]',
    );
  });
  it('RemoteStopTransaction CALL', () => {
    const payload = { transactionId: 42 };
    validateRemoteStopRequest(payload);
    expect(serializeCall('msg-2', 'RemoteStopTransaction', payload)).toBe('[2,"msg-2","RemoteStopTransaction",{"transactionId":42}]');
  });
  it('a CALLRESULT frame from the station parses into a response', () => {
    const f = parseFrame('[3,"msg-1",{"status":"Accepted"}]');
    expect(f.kind).toBe('result');
    if (f.kind === 'result') expect(parseRemoteStartResponse(f.payload)).toEqual({ ok: true, status: 'Accepted' });
  });
  it('a CALLERROR frame from the station parses as an error frame', () => {
    expect(parseFrame('[4,"msg-1","NotSupported","no",{}]')).toMatchObject({ kind: 'error', code: 'NotSupported' });
  });
});

describe('RemoteStartTransaction request validation', () => {
  it('accepts idTag only, and with connectorId', () => {
    expect(() => validateRemoteStartRequest({ idTag: 'a' })).not.toThrow();
    expect(() => validateRemoteStartRequest({ idTag: 'a', connectorId: 3 })).not.toThrow();
  });
  it('accepts idTag of 20 characters, rejects 21', () => {
    expect(() => validateRemoteStartRequest({ idTag: 'a'.repeat(20) })).not.toThrow();
    expect(() => validateRemoteStartRequest({ idTag: 'a'.repeat(21) })).toThrow(OutboundPayloadError);
  });
  it.each([
    ['missing idTag', {}],
    ['idTag not a string', { idTag: 5 }],
    ['connectorId not an integer', { idTag: 'a', connectorId: 1.5 }],
    ['unknown property', { idTag: 'a', foo: 1 }],
    ['not an object', 'x'],
    ['null', null],
  ])('rejects %s', (_n, payload) => {
    expect(() => validateRemoteStartRequest(payload)).toThrow(OutboundPayloadError);
  });
  it('does not echo the offending idTag in the error', () => {
    const tag = 'LEAKME-LEAKME-LEAKME-LEAKME';
    try {
      validateRemoteStartRequest({ idTag: tag });
      throw new Error('expected a throw');
    } catch (e) {
      expect(JSON.stringify([(e as Error).message, (e as OutboundPayloadError).errors])).not.toContain('LEAKME');
    }
  });
});

describe('RemoteStopTransaction request validation', () => {
  it('accepts an integer transactionId', () => {
    expect(() => validateRemoteStopRequest({ transactionId: 1 })).not.toThrow();
  });
  it.each([
    ['missing', {}],
    ['string id', { transactionId: '1' }],
    ['fractional id', { transactionId: 1.5 }],
    ['extra property', { transactionId: 1, x: 1 }],
  ])('rejects %s', (_n, payload) => {
    expect(() => validateRemoteStopRequest(payload)).toThrow(OutboundPayloadError);
  });
});

describe.each([
  ['RemoteStartTransaction', parseRemoteStartResponse],
  ['RemoteStopTransaction', parseRemoteStopResponse],
])('%s response parsing', (_name, parse) => {
  it('Accepted and Rejected are ok:true', () => {
    expect(parse({ status: 'Accepted' })).toEqual({ ok: true, status: 'Accepted' });
    expect(parse({ status: 'Rejected' })).toEqual({ ok: true, status: 'Rejected' });
  });
  it.each([
    ['unknown status', { status: 'Pending' }],
    ['missing status', {}],
    ['status wrong type', { status: 1 }],
    ['extra property', { status: 'Accepted', extra: true }],
    ['array', []],
    ['null', null],
    ['string', 'Accepted'],
  ])('%s is ok:false', (_n, payload) => {
    const r = parse(payload);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason.length).toBeGreaterThan(0);
  });
});
