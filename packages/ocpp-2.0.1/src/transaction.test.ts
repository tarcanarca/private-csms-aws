import { describe, expect, it } from 'vitest';
import { fromTransactionEventStartedDecision, toCanonicalSampledValue, toCanonicalTransactionEventStarted } from './transaction.js';

describe('2.0.1 meter value conversion (ADR 0007 T11)', () => {
  it('applies the unit multiplier and keeps the unit', () => {
    expect(toCanonicalSampledValue({ value: 1.1, unitOfMeasure: { unit: 'Wh', multiplier: 3 } })).toEqual({ value: '1100', unit: 'Wh' });
    expect(toCanonicalSampledValue({ value: 1500, unitOfMeasure: { unit: 'Wh', multiplier: -3 } })).toEqual({ value: '1.5', unit: 'Wh' });
    expect(toCanonicalSampledValue({ value: 7.25, context: 'Sample.Periodic', measurand: 'Energy.Active.Import.Register', phase: 'L1', location: 'Outlet' })).toEqual({
      value: '7.25', context: 'Sample.Periodic', measurand: 'Energy.Active.Import.Register', phase: 'L1', location: 'Outlet',
    });
  });
});

describe('TransactionEvent Started adapter', () => {
  const p = {
    eventType: 'Started' as const, timestamp: '2026-12-04T10:00:00Z', triggerReason: 'Authorized', seqNo: 0,
    transactionInfo: { transactionId: 'tx-9', chargingState: 'EVConnected' }, evse: { id: 2, connectorId: 1 },
    idToken: { idToken: 'TAG', type: 'ISO14443' as const },
    meterValue: [{ timestamp: '2026-12-04T10:00:00Z', sampledValue: [{ value: 2, unitOfMeasure: { unit: 'kWh' }, context: 'Transaction.Begin' }] }],
  };
  it('maps to the canonical request', () => {
    const ctx = { stationId: 'CP1', connectionId: '11111111-1111-4111-8111-111111111111', ocppMessageId: 'm', receivedAt: new Date('2026-12-04T10:00:01Z') };
    expect(toCanonicalTransactionEventStarted(ctx, p)).toEqual({
      stationId: 'CP1', ocppVersion: '2.0.1', connectionId: ctx.connectionId, ocppMessageId: 'm', receivedAt: '2026-12-04T10:00:01.000Z',
      eventType: 'Started', transactionId: 'tx-9', seqNo: 0, timestamp: '2026-12-04T10:00:00Z', triggerReason: 'Authorized',
      evseId: 2, connectorId: 1, chargingState: 'EVConnected', idToken: { idToken: 'TAG', type: 'ISO14443' },
      meterValue: [{ timestamp: '2026-12-04T10:00:00Z', sampledValue: [{ value: '2', unit: 'kWh', context: 'Transaction.Begin' }] }],
    });
  });
  it('forwards transactionInfo.remoteStartId (ADR 0008 D5b)', () => {
    const ctx = { stationId: 'CP1', connectionId: '11111111-1111-4111-8111-111111111111', ocppMessageId: 'm', receivedAt: new Date('2026-12-04T10:00:01Z') };
    const withId = { ...p, transactionInfo: { ...p.transactionInfo, remoteStartId: 42 } };
    expect(toCanonicalTransactionEventStarted(ctx, withId).remoteStartId).toBe(42);
    expect(toCanonicalTransactionEventStarted(ctx, p)).not.toHaveProperty('remoteStartId');
  });
  it('answers idTokenInfo only when a token was sent', () => {
    expect(fromTransactionEventStartedDecision({ authorizationStatus: 'Accepted' }, true)).toEqual({ idTokenInfo: { status: 'Accepted' } });
    expect(fromTransactionEventStartedDecision({ authorizationStatus: null }, false)).toEqual({});
  });
});
