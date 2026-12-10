import { describe, expect, it } from 'vitest';
import {
  assertSupportedAction,
  assertValidResponsePayload,
  ErrorCode,
  fromAuthorizeDecision,
  fromTransactionEventStartedDecision,
  OcppCallError,
  validateRequestPayload,
  type SupportedAction,
} from '@csms/ocpp-2.0.1';

function codeOf(fn: () => void): string | undefined {
  try {
    fn();
    return undefined;
  } catch (err) {
    if (err instanceof OcppCallError) return err.code;
    throw err;
  }
}
const req = (action: SupportedAction, payload: unknown) => codeOf(() => validateRequestPayload(action, payload));
const res = (action: SupportedAction, payload: unknown) => codeOf(() => assertValidResponsePayload(action, payload));

const BOOT = { reason: 'PowerUp', chargingStation: { vendorName: 'ACME', model: 'Z2', modem: { iccid: '8901', imsi: '2400' } } };
const STARTED = {
  eventType: 'Started',
  timestamp: '2026-12-04T10:00:00Z',
  triggerReason: 'Authorized',
  seqNo: 0,
  transactionInfo: { transactionId: 'tx-1', chargingState: 'EVConnected' },
  evse: { id: 1, connectorId: 1 },
  idToken: { idToken: 'DEMOTAG001', type: 'ISO14443' },
  meterValue: [{ timestamp: '2026-12-04T10:00:00Z', sampledValue: [{ value: 1000, context: 'Transaction.Begin', unitOfMeasure: { unit: 'Wh' } }] }],
};

describe('OCPP 2.0.1 action support', () => {
  it('accepts the Phase 3 actions', () => {
    for (const a of ['Authorize', 'BootNotification', 'Heartbeat', 'MeterValues', 'StatusNotification', 'TransactionEvent']) {
      expect(codeOf(() => assertSupportedAction(a))).toBeUndefined();
    }
  });
  it('answers NotSupported for known unbuilt actions and NotImplemented for unknown ones', () => {
    expect(codeOf(() => assertSupportedAction('NotifyEvent'))).toBe(ErrorCode.NotSupported);
    expect(codeOf(() => assertSupportedAction('StartTransaction'))).toBe(ErrorCode.NotImplemented);
  });
});

describe('BootNotification (2.0.1)', () => {
  it('accepts a valid request and response', () => {
    expect(req('BootNotification', BOOT)).toBeUndefined();
    expect(res('BootNotification', { currentTime: '2026-12-04T10:00:00Z', interval: 300, status: 'Accepted' })).toBeUndefined();
  });
  it('reports a missing reason as OccurrenceConstraintViolation', () => {
    expect(req('BootNotification', { chargingStation: BOOT.chargingStation })).toBe(ErrorCode.OccurrenceConstraintViolation);
  });
  it('reports a wrong type as TypeConstraintViolation and a bad enum as PropertyConstraintViolation', () => {
    expect(req('BootNotification', { ...BOOT, chargingStation: { vendorName: 1, model: 'Z2' } })).toBe(ErrorCode.TypeConstraintViolation);
    expect(req('BootNotification', { ...BOOT, reason: 'Bored' })).toBe(ErrorCode.PropertyConstraintViolation);
  });
  it('flags an invalid own response as InternalError', () => {
    expect(res('BootNotification', { currentTime: 'now', interval: 300, status: 'Accepted' })).toBe(ErrorCode.InternalError);
  });
});

describe('Heartbeat (2.0.1)', () => {
  it('accepts {} and rejects unknown properties', () => {
    expect(req('Heartbeat', {})).toBeUndefined();
    expect(req('Heartbeat', { x: 1 })).toBe(ErrorCode.PropertyConstraintViolation);
    expect(res('Heartbeat', { currentTime: '2026-12-04T10:00:00Z' })).toBeUndefined();
  });
});

describe('Authorize (2.0.1)', () => {
  it('accepts an idToken up to 36 characters', () => {
    expect(req('Authorize', { idToken: { idToken: 'x'.repeat(36), type: 'ISO14443' } })).toBeUndefined();
    expect(res('Authorize', { idTokenInfo: { status: 'Accepted' } })).toBeUndefined();
  });
  it('rejects an idToken over 36 characters, a missing type and an unknown type', () => {
    expect(req('Authorize', { idToken: { idToken: 'x'.repeat(37), type: 'ISO14443' } })).toBe(ErrorCode.PropertyConstraintViolation);
    expect(req('Authorize', { idToken: { idToken: 'A' } })).toBe(ErrorCode.OccurrenceConstraintViolation);
    expect(req('Authorize', { idToken: { idToken: 'A', type: 'Barcode' } })).toBe(ErrorCode.PropertyConstraintViolation);
  });
});

describe('TransactionEvent (2.0.1)', () => {
  it('accepts Started, Updated and Ended', () => {
    expect(req('TransactionEvent', STARTED)).toBeUndefined();
    expect(req('TransactionEvent', { ...STARTED, eventType: 'Updated', seqNo: 1, triggerReason: 'MeterValuePeriodic' })).toBeUndefined();
    expect(
      req('TransactionEvent', {
        ...STARTED, eventType: 'Ended', seqNo: 2, triggerReason: 'EVCommunicationLost',
        transactionInfo: { transactionId: 'tx-1', stoppedReason: 'EVDisconnected' },
      }),
    ).toBeUndefined();
    expect(res('TransactionEvent', {})).toBeUndefined();
    expect(res('TransactionEvent', { idTokenInfo: { status: 'Invalid' } })).toBeUndefined();
  });
  it('requires transactionInfo.transactionId', () => {
    expect(req('TransactionEvent', { ...STARTED, transactionInfo: { chargingState: 'Charging' } })).toBe(ErrorCode.OccurrenceConstraintViolation);
    expect(req('TransactionEvent', { ...STARTED, transactionInfo: undefined })).toBe(ErrorCode.OccurrenceConstraintViolation);
  });
  it('rejects a transactionId over 36 characters and a non-integer seqNo', () => {
    expect(req('TransactionEvent', { ...STARTED, transactionInfo: { transactionId: 'x'.repeat(37) } })).toBe(ErrorCode.PropertyConstraintViolation);
    expect(req('TransactionEvent', { ...STARTED, seqNo: 1.5 })).toBe(ErrorCode.TypeConstraintViolation);
  });
  it('rejects a numeric sampled value sent as a string', () => {
    expect(
      req('TransactionEvent', { ...STARTED, meterValue: [{ timestamp: '2026-12-04T10:00:00Z', sampledValue: [{ value: '1000' }] }] }),
    ).toBe(ErrorCode.TypeConstraintViolation);
  });
});

describe('StatusNotification and MeterValues (2.0.1)', () => {
  it('accepts valid requests', () => {
    expect(req('StatusNotification', { timestamp: '2026-12-04T10:00:00Z', connectorStatus: 'Occupied', evseId: 1, connectorId: 1 })).toBeUndefined();
    expect(req('MeterValues', { evseId: 1, meterValue: [{ timestamp: '2026-12-04T10:00:00Z', sampledValue: [{ value: 1.5 }] }] })).toBeUndefined();
    expect(res('StatusNotification', {})).toBeUndefined();
    expect(res('MeterValues', {})).toBeUndefined();
  });
  it('rejects the 1.6 status enum and a missing evseId', () => {
    expect(req('StatusNotification', { timestamp: '2026-12-04T10:00:00Z', connectorStatus: 'Charging', evseId: 1, connectorId: 1 })).toBe(
      ErrorCode.PropertyConstraintViolation,
    );
    expect(req('StatusNotification', { timestamp: '2026-12-04T10:00:00Z', connectorStatus: 'Occupied', connectorId: 1 })).toBe(
      ErrorCode.OccurrenceConstraintViolation,
    );
  });
});

describe('driver group token as groupIdToken (ADR 0009 D6, D8)', () => {
  const token = '4A6B8C7D8E9F0A1B2C3D';
  const group = { idToken: token, type: 'Central' };
  it('Authorize answers carry it in idTokenInfo, as a Central token, and the answer is valid', () => {
    const answer = fromAuthorizeDecision({ status: 'Accepted', driverGroupToken: token });
    expect(answer).toEqual({ idTokenInfo: { status: 'Accepted', groupIdToken: group } });
    expect(res('Authorize', answer)).toBeUndefined();
    expect(fromAuthorizeDecision({ status: 'Accepted' })).toEqual({ idTokenInfo: { status: 'Accepted' } });
    expect(fromAuthorizeDecision({ status: 'Invalid' })).toEqual({ idTokenInfo: { status: 'Invalid' } });
  });
  it('TransactionEvent Started answers carry it only when the station sent an idToken and a decision exists', () => {
    const answer = fromTransactionEventStartedDecision({ authorizationStatus: 'Accepted', driverGroupToken: token }, true);
    expect(answer).toEqual({ idTokenInfo: { status: 'Accepted', groupIdToken: group } });
    expect(res('TransactionEvent', answer)).toBeUndefined();
    expect(fromTransactionEventStartedDecision({ authorizationStatus: 'Accepted', driverGroupToken: token }, false)).toEqual({});
    expect(fromTransactionEventStartedDecision({ authorizationStatus: null }, true)).toEqual({});
    expect(fromTransactionEventStartedDecision({ authorizationStatus: 'Invalid' }, true)).toEqual({ idTokenInfo: { status: 'Invalid' } });
  });
  it('the response schema still rejects a group token that is too long or has no type', () => {
    expect(res('Authorize', { idTokenInfo: { status: 'Accepted', groupIdToken: { idToken: 'x'.repeat(37), type: 'Central' } } })).toBe(ErrorCode.InternalError);
    expect(res('Authorize', { idTokenInfo: { status: 'Accepted', groupIdToken: { idToken: token } } })).toBe(ErrorCode.InternalError);
  });
});
