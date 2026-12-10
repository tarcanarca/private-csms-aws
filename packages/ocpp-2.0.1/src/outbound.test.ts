import { describe, expect, it } from 'vitest';
import type { ClaimedCommand } from '@csms/contracts';
import { actionFor, OutboundPayloadError, toOutboundPayload, toRequestStartTransaction, toRequestStopTransaction } from './index.js';

const base: ClaimedCommand = {
  commandId: '11111111-1111-4111-8111-111111111111',
  attemptId: '22222222-2222-4222-8222-222222222222',
  stationId: 'CS-1',
  commandType: 'RemoteStart',
  connectorId: null,
  evseId: null,
  transactionId: null,
  idTag: null,
  remoteStartId: null,
  reservation: null,
};
const start = (o: Partial<ClaimedCommand> = {}): ClaimedCommand => ({ ...base, idTag: 'TAG-SECRET-1', remoteStartId: 7, ...o });
const stop = (o: Partial<ClaimedCommand> = {}): ClaimedCommand => ({ ...base, commandType: 'RemoteStop', transactionId: 'tx-abc', ...o });
const message = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(OutboundPayloadError);
    return (e as Error).message;
  }
  throw new Error('expected a throw');
};

describe('2.0.1 outbound adapters', () => {
  it('maps action names', () => {
    expect(actionFor('RemoteStart')).toBe('RequestStartTransaction');
    expect(actionFor('RemoteStop')).toBe('RequestStopTransaction');
  });
  it('RequestStart without evse omits evseId', () => {
    expect(toRequestStartTransaction(start())).toEqual({ idToken: { idToken: 'TAG-SECRET-1', type: 'Central' }, remoteStartId: 7 });
  });
  it('RequestStart with evse', () => {
    expect(toRequestStartTransaction(start({ evseId: 1 }))).toEqual({
      idToken: { idToken: 'TAG-SECRET-1', type: 'Central' },
      remoteStartId: 7,
      evseId: 1,
    });
  });
  it('accepts an idToken of 36 characters and rejects 37, without echoing it', () => {
    expect(toRequestStartTransaction(start({ idTag: 'a'.repeat(36) })).idToken.idToken).toHaveLength(36);
    const tag = 'S'.repeat(37);
    const m = message(() => toRequestStartTransaction(start({ idTag: tag })));
    expect(m).toContain('/idToken/idToken');
    expect(m).not.toContain(tag);
  });
  it('rejects evseId 0, missing idTag and missing remoteStartId', () => {
    expect(() => toRequestStartTransaction(start({ evseId: 0 }))).toThrow(OutboundPayloadError);
    expect(() => toRequestStartTransaction(start({ idTag: null }))).toThrow(OutboundPayloadError);
    expect(() => toRequestStartTransaction(start({ remoteStartId: null }))).toThrow(OutboundPayloadError);
  });
  it('RequestStop passes the string transaction id through (max 36)', () => {
    expect(toRequestStopTransaction(stop())).toEqual({ transactionId: 'tx-abc' });
    expect(toRequestStopTransaction(stop({ transactionId: 'x'.repeat(36) })).transactionId).toHaveLength(36);
    expect(() => toRequestStopTransaction(stop({ transactionId: 'x'.repeat(37) }))).toThrow(OutboundPayloadError);
    expect(() => toRequestStopTransaction(stop({ transactionId: null }))).toThrow(OutboundPayloadError);
  });
  it('rejects the wrong command type', () => {
    expect(() => toRequestStopTransaction(start())).toThrow(OutboundPayloadError);
    expect(() => toRequestStartTransaction(stop())).toThrow(OutboundPayloadError);
  });
  it('toOutboundPayload dispatches on command type', () => {
    expect(toOutboundPayload(stop())).toEqual({ transactionId: 'tx-abc' });
  });
});
