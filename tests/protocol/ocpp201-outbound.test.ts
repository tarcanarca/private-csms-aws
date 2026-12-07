import { describe, expect, it } from 'vitest';
import {
  OutboundPayloadError,
  parseFrame,
  parseRemoteStartResponse,
  parseRemoteStopResponse,
  serializeCall,
  validateRemoteStartRequest,
  validateRemoteStopRequest,
} from '@csms/ocpp-2.0.1';

const START = { idToken: { idToken: 'ABC123', type: 'Central' }, remoteStartId: 9, evseId: 1 };

describe('OCPP 2.0.1 outbound frames (golden)', () => {
  it('RequestStartTransaction CALL', () => {
    validateRemoteStartRequest(START);
    expect(serializeCall('msg-1', 'RequestStartTransaction', START)).toBe(
      '[2,"msg-1","RequestStartTransaction",{"idToken":{"idToken":"ABC123","type":"Central"},"remoteStartId":9,"evseId":1}]',
    );
  });
  it('RequestStopTransaction CALL', () => {
    const payload = { transactionId: 'tx-1' };
    validateRemoteStopRequest(payload);
    expect(serializeCall('msg-2', 'RequestStopTransaction', payload)).toBe('[2,"msg-2","RequestStopTransaction",{"transactionId":"tx-1"}]');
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

describe('RequestStartTransaction request validation', () => {
  it('accepts without evseId', () => {
    expect(() => validateRemoteStartRequest({ idToken: START.idToken, remoteStartId: 1 })).not.toThrow();
  });
  it('accepts idToken of 36 characters, rejects 37', () => {
    const at = (n: number) => ({ ...START, idToken: { idToken: 'a'.repeat(n), type: 'Central' } });
    expect(() => validateRemoteStartRequest(at(36))).not.toThrow();
    expect(() => validateRemoteStartRequest(at(37))).toThrow(OutboundPayloadError);
  });
  it.each([
    ['missing remoteStartId', { idToken: START.idToken }],
    ['missing idToken', { remoteStartId: 1 }],
    ['idToken without type', { idToken: { idToken: 'a' }, remoteStartId: 1 }],
    ['unknown idToken type', { idToken: { idToken: 'a', type: 'Bogus' }, remoteStartId: 1 }],
    ['remoteStartId a string', { idToken: START.idToken, remoteStartId: '1' }],
    ['evseId fractional', { ...START, evseId: 1.5 }],
    ['unknown property', { ...START, foo: 1 }],
    ['null', null],
  ])('rejects %s', (_n, payload) => {
    expect(() => validateRemoteStartRequest(payload)).toThrow(OutboundPayloadError);
  });
  it('does not echo the offending idToken in the error', () => {
    try {
      validateRemoteStartRequest({ idToken: { idToken: 'LEAKME'.repeat(7), type: 'Central' }, remoteStartId: 1 });
      throw new Error('expected a throw');
    } catch (e) {
      expect(JSON.stringify([(e as Error).message, (e as OutboundPayloadError).errors])).not.toContain('LEAKME');
    }
  });
});

describe('RequestStopTransaction request validation', () => {
  it('accepts a string of 36 characters, rejects 37', () => {
    expect(() => validateRemoteStopRequest({ transactionId: 'a'.repeat(36) })).not.toThrow();
    expect(() => validateRemoteStopRequest({ transactionId: 'a'.repeat(37) })).toThrow(OutboundPayloadError);
  });
  it.each([
    ['missing', {}],
    ['numeric id', { transactionId: 1 }],
    ['extra property', { transactionId: 'a', x: 1 }],
  ])('rejects %s', (_n, payload) => {
    expect(() => validateRemoteStopRequest(payload)).toThrow(OutboundPayloadError);
  });
});

describe.each([
  ['RequestStartTransaction', parseRemoteStartResponse],
  ['RequestStopTransaction', parseRemoteStopResponse],
])('%s response parsing', (_name, parse) => {
  it('Accepted and Rejected are ok:true', () => {
    expect(parse({ status: 'Accepted' })).toEqual({ ok: true, status: 'Accepted' });
    expect(parse({ status: 'Rejected' })).toEqual({ ok: true, status: 'Rejected' });
  });
  it('accepts the optional statusInfo', () => {
    expect(parse({ status: 'Rejected', statusInfo: { reasonCode: 'Busy', additionalInfo: 'x' } })).toEqual({ ok: true, status: 'Rejected' });
  });
  it.each([
    ['unknown status', { status: 'Pending' }],
    ['missing status', {}],
    ['status wrong type', { status: 1 }],
    ['extra property', { status: 'Accepted', extra: true }],
    ['statusInfo without reasonCode', { status: 'Accepted', statusInfo: {} }],
    ['array', []],
    ['null', null],
  ])('%s is ok:false', (_n, payload) => {
    const r = parse(payload);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason.length).toBeGreaterThan(0);
  });
});

describe('RequestStartTransaction response transactionId', () => {
  it('accepts the optional transactionId (36 max) and rejects 37', () => {
    expect(parseRemoteStartResponse({ status: 'Accepted', transactionId: 'a'.repeat(36) }).ok).toBe(true);
    expect(parseRemoteStartResponse({ status: 'Accepted', transactionId: 'a'.repeat(37) }).ok).toBe(false);
  });
});
