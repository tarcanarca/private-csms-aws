import { describe, expect, it } from 'vitest';
import { assertValidResponsePayload, fromAuthorizeDecision, fromStartTransactionDecision, OcppCallError, validateRequestPayload } from '@csms/ocpp-1.6';

const code = (fn: () => void): string | undefined => {
  try {
    fn();
  } catch (e) {
    if (e instanceof OcppCallError) return e.code;
    throw e;
  }
  return undefined;
};

describe('BootNotification request (OCA 1.6 schema)', () => {
  it('accepts the minimal payload (vendor + model)', () => {
    expect(code(() => validateRequestPayload('BootNotification', { chargePointVendor: 'V', chargePointModel: 'M' }))).toBeUndefined();
  });
  it('accepts every optional field at its maximum length', () => {
    const p = {
      chargePointVendor: 'v'.repeat(20), chargePointModel: 'm'.repeat(20), chargePointSerialNumber: 's'.repeat(25),
      chargeBoxSerialNumber: 'b'.repeat(25), firmwareVersion: 'f'.repeat(50), iccid: 'i'.repeat(20), imsi: 'i'.repeat(20),
      meterType: 't'.repeat(25), meterSerialNumber: 'n'.repeat(25),
    };
    expect(code(() => validateRequestPayload('BootNotification', p))).toBeUndefined();
  });
  it.each([
    ['missing chargePointModel', { chargePointVendor: 'V' }, 'OccurenceConstraintViolation'],
    ['missing vendor', { chargePointModel: 'M' }, 'OccurenceConstraintViolation'],
    ['vendor not a string', { chargePointVendor: 5, chargePointModel: 'M' }, 'TypeConstraintViolation'],
    ['vendor too long (21)', { chargePointVendor: 'v'.repeat(21), chargePointModel: 'M' }, 'PropertyConstraintViolation'],
    ['firmwareVersion too long (51)', { chargePointVendor: 'V', chargePointModel: 'M', firmwareVersion: 'f'.repeat(51) }, 'PropertyConstraintViolation'],
    ['unknown property', { chargePointVendor: 'V', chargePointModel: 'M', extra: 1 }, 'PropertyConstraintViolation'],
    ['payload not an object', 'nope', 'TypeConstraintViolation'],
    ['payload null', null, 'TypeConstraintViolation'],
  ])('rejects: %s', (_n, payload, expected) => {
    expect(code(() => validateRequestPayload('BootNotification', payload))).toBe(expected);
  });
});

describe('BootNotification response (self-check)', () => {
  const ok = { status: 'Accepted', currentTime: '2026-11-19T10:00:00.000Z', interval: 300 };
  it('accepts valid responses for each status', () => {
    for (const status of ['Accepted', 'Pending', 'Rejected']) {
      expect(code(() => assertValidResponsePayload('BootNotification', { ...ok, status }))).toBeUndefined();
    }
  });
  it.each([
    ['unknown status', { ...ok, status: 'Maybe' }],
    ['missing interval', { status: 'Accepted', currentTime: ok.currentTime }],
    ['non-integer interval', { ...ok, interval: 1.5 }],
    ['bad date-time', { ...ok, currentTime: '2026-13-45' }],
    ['extra property', { ...ok, extra: true }],
  ])('flags %s as server InternalError', (_n, payload) => {
    expect(code(() => assertValidResponsePayload('BootNotification', payload))).toBe('InternalError');
  });
});

describe('Heartbeat', () => {
  it('request must be an empty object', () => {
    expect(code(() => validateRequestPayload('Heartbeat', {}))).toBeUndefined();
    expect(code(() => validateRequestPayload('Heartbeat', { a: 1 }))).toBe('PropertyConstraintViolation');
  });
  it('response requires a date-time currentTime', () => {
    expect(code(() => assertValidResponsePayload('Heartbeat', { currentTime: '2026-11-19T10:00:00Z' }))).toBeUndefined();
    expect(code(() => assertValidResponsePayload('Heartbeat', {}))).toBe('InternalError');
    expect(code(() => assertValidResponsePayload('Heartbeat', { currentTime: 'now' }))).toBe('InternalError');
  });
});

describe('Authorize (OCA 1.6 schema)', () => {
  it('accepts an idTag of up to 20 characters', () => {
    expect(code(() => validateRequestPayload('Authorize', { idTag: 'a'.repeat(20) }))).toBeUndefined();
  });
  it.each([
    ['missing idTag', {}, 'OccurenceConstraintViolation'],
    ['idTag not a string', { idTag: 1 }, 'TypeConstraintViolation'],
    ['idTag too long (21)', { idTag: 'a'.repeat(21) }, 'PropertyConstraintViolation'],
    ['unknown property', { idTag: 'a', extra: 1 }, 'PropertyConstraintViolation'],
  ])('rejects: %s', (_n, payload, expected) => {
    expect(code(() => validateRequestPayload('Authorize', payload))).toBe(expected);
  });
  it('response self-check accepts Accepted and Invalid and flags bad payloads', () => {
    for (const status of ['Accepted', 'Invalid']) {
      expect(code(() => assertValidResponsePayload('Authorize', { idTagInfo: { status } }))).toBeUndefined();
    }
    expect(code(() => assertValidResponsePayload('Authorize', { idTagInfo: { status: 'Maybe' } }))).toBe('InternalError');
  });
  it('a driver group token goes out as parentIdTag, 20 characters at most (ADR 0009 D6, D8)', () => {
    const token = '4A6B8C7D8E9F0A1B2C3D';
    expect(fromAuthorizeDecision({ status: 'Accepted', driverGroupToken: token })).toEqual({ idTagInfo: { status: 'Accepted', parentIdTag: token } });
    expect(fromAuthorizeDecision({ status: 'Accepted' })).toEqual({ idTagInfo: { status: 'Accepted' } });
    expect(fromStartTransactionDecision({ transactionId: 7, authorizationStatus: 'Accepted', driverGroupToken: token })).toEqual({
      transactionId: 7, idTagInfo: { status: 'Accepted', parentIdTag: token },
    });
    expect(fromStartTransactionDecision({ transactionId: 7, authorizationStatus: 'Invalid' })).toEqual({ transactionId: 7, idTagInfo: { status: 'Invalid' } });
    expect(code(() => assertValidResponsePayload('Authorize', fromAuthorizeDecision({ status: 'Accepted', driverGroupToken: token })))).toBeUndefined();
    expect(code(() => assertValidResponsePayload('StartTransaction', fromStartTransactionDecision({ transactionId: 7, authorizationStatus: 'Accepted', driverGroupToken: token })))).toBeUndefined();
    expect(code(() => assertValidResponsePayload('Authorize', { idTagInfo: { status: 'Accepted', parentIdTag: `${token}0` } }))).toBe('InternalError');
    expect(code(() => assertValidResponsePayload('Authorize', {}))).toBe('InternalError');
  });
});

describe('StartTransaction (OCA 1.6 schema)', () => {
  const ok = { connectorId: 1, idTag: 'TAG', meterStart: 0, timestamp: '2026-12-02T10:00:00Z' };
  it('accepts the minimal payload and an optional reservationId', () => {
    expect(code(() => validateRequestPayload('StartTransaction', ok))).toBeUndefined();
    expect(code(() => validateRequestPayload('StartTransaction', { ...ok, reservationId: 7 }))).toBeUndefined();
  });
  it.each([
    ['missing meterStart', { connectorId: 1, idTag: 'T', timestamp: ok.timestamp }, 'OccurenceConstraintViolation'],
    ['connectorId not an integer', { ...ok, connectorId: 1.5 }, 'TypeConstraintViolation'],
    ['bad timestamp', { ...ok, timestamp: 'today' }, 'PropertyConstraintViolation'],
    ['idTag too long', { ...ok, idTag: 'x'.repeat(21) }, 'PropertyConstraintViolation'],
  ])('rejects: %s', (_n, payload, expected) => {
    expect(code(() => validateRequestPayload('StartTransaction', payload))).toBe(expected);
  });
  it('response self-check requires transactionId and idTagInfo', () => {
    expect(code(() => assertValidResponsePayload('StartTransaction', { transactionId: 1, idTagInfo: { status: 'Invalid' } }))).toBeUndefined();
    expect(code(() => assertValidResponsePayload('StartTransaction', { idTagInfo: { status: 'Accepted' } }))).toBe('InternalError');
  });
});
