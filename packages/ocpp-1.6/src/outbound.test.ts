import { describe, expect, it } from 'vitest';
import type { ClaimedCommand } from '@csms/contracts';
import { actionFor, OutboundPayloadError, toOutboundPayload, toRemoteStartTransaction, toRemoteStopTransaction } from './index.js';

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
const start = (o: Partial<ClaimedCommand> = {}): ClaimedCommand => ({ ...base, idTag: 'TAG-SECRET-1', ...o });
const stop = (o: Partial<ClaimedCommand> = {}): ClaimedCommand => ({ ...base, commandType: 'RemoteStop', transactionId: '42', ...o });
const message = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(OutboundPayloadError);
    return (e as Error).message;
  }
  throw new Error('expected a throw');
};

describe('1.6 outbound adapters', () => {
  it('maps action names', () => {
    expect(actionFor('RemoteStart')).toBe('RemoteStartTransaction');
    expect(actionFor('RemoteStop')).toBe('RemoteStopTransaction');
  });
  it('RemoteStart without connector omits connectorId', () => {
    expect(toRemoteStartTransaction(start())).toEqual({ idTag: 'TAG-SECRET-1' });
  });
  it('RemoteStart with an evseId is refused, not silently sent without it', () => {
    expect(() => toRemoteStartTransaction(start({ evseId: 1 }))).toThrow(OutboundPayloadError);
  });
  it('RemoteStart with connector', () => {
    expect(toRemoteStartTransaction(start({ connectorId: 2 }))).toEqual({ idTag: 'TAG-SECRET-1', connectorId: 2 });
  });
  it('accepts an idTag of 20 characters and rejects 21, without echoing it', () => {
    expect(toRemoteStartTransaction(start({ idTag: 'a'.repeat(20) })).idTag).toHaveLength(20);
    const tag = 'SECRETSECRETSECRETSEC1';
    const m = message(() => toRemoteStartTransaction(start({ idTag: tag })));
    expect(m).toContain('/idTag');
    expect(m).not.toContain(tag);
  });
  it('rejects a RemoteStart without idTag', () => {
    expect(() => toRemoteStartTransaction(start({ idTag: null }))).toThrow(OutboundPayloadError);
  });
  it('RemoteStop converts the string transaction id to an integer', () => {
    expect(toRemoteStopTransaction(stop())).toEqual({ transactionId: 42 });
  });
  it.each(['abc', '1.5', '-1', '', '007', ' 4', '99999999999999999999', '4e2'])('RemoteStop rejects transaction id %j', (id) => {
    expect(() => toRemoteStopTransaction(stop({ transactionId: id }))).toThrow(OutboundPayloadError);
  });
  it('RemoteStop rejects a missing transaction id and a wrong command type', () => {
    expect(() => toRemoteStopTransaction(stop({ transactionId: null }))).toThrow(OutboundPayloadError);
    expect(() => toRemoteStopTransaction(start())).toThrow(OutboundPayloadError);
    expect(() => toRemoteStartTransaction(stop())).toThrow(OutboundPayloadError);
  });
  it('toOutboundPayload dispatches on command type', () => {
    expect(toOutboundPayload(stop())).toEqual({ transactionId: 42 });
    expect(toOutboundPayload(start())).toEqual({ idTag: 'TAG-SECRET-1' });
  });
});
