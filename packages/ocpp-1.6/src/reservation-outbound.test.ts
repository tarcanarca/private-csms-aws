import type { ClaimedCommand } from '@csms/contracts';
import { describe, expect, it } from 'vitest';
import {
  actionFor,
  OutboundPayloadError,
  parseCancelReservationResponse,
  parseRemoteStartResponse,
  parseRemoteStopResponse,
  parseReserveNowResponse,
  toCancelReservation,
  toOutboundPayload,
  toReserveNow,
  validateCancelReservationRequest,
  validateReserveNowRequest,
} from './index.js';

const TOKEN = '4A6B8C7D8E9F0A1B2C3D';
const reservation = { wireReservationId: 77, driverGroupToken: TOKEN, expiresAt: '2027-01-01T11:00:00.000Z' };
const base: ClaimedCommand = {
  commandId: '11111111-1111-4111-8111-111111111111', attemptId: '22222222-2222-4222-8222-222222222222', stationId: 'CS-1',
  commandType: 'ReserveNow', connectorId: null, evseId: null, transactionId: null, idTag: null, remoteStartId: null, reservation,
};
const reserve = (o: Partial<ClaimedCommand> = {}): ClaimedCommand => ({ ...base, ...o });
const cancel = (o: Partial<ClaimedCommand> = {}): ClaimedCommand => ({ ...base, commandType: 'CancelReservation', ...o });
const message = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
  return '';
};

// ADR 0009 D2, D8: a station-level reservation, connector 0, the driver group token as idTag and parentIdTag.
describe('1.6 ReserveNow and CancelReservation adapters', () => {
  it('names the OCPP actions', () => {
    expect(actionFor('ReserveNow')).toBe('ReserveNow');
    expect(actionFor('CancelReservation')).toBe('CancelReservation');
  });
  it('builds a station-level ReserveNow: connector 0, the token as idTag and parentIdTag, the wire id and the expiry', () => {
    expect(toReserveNow(reserve())).toEqual({ connectorId: 0, expiryDate: '2027-01-01T11:00:00.000Z', idTag: TOKEN, parentIdTag: TOKEN, reservationId: 77 });
    expect(toOutboundPayload(reserve())).toEqual(toReserveNow(reserve()));
  });
  it('builds a CancelReservation with the wire id only', () => {
    expect(toCancelReservation(cancel())).toEqual({ reservationId: 77 });
    expect(toOutboundPayload(cancel())).toEqual({ reservationId: 77 });
  });
  it('fits the OCPP 1.6 idTag limit of 20 characters', () => {
    expect(TOKEN).toHaveLength(20);
    expect(() => validateReserveNowRequest({ connectorId: 0, expiryDate: reservation.expiresAt, idTag: `${TOKEN}X`, reservationId: 1 })).toThrow(OutboundPayloadError);
  });
  it('refuses a command without its reservation, or of the wrong type, and never puts the token in an error', () => {
    expect(() => toReserveNow(reserve({ reservation: null }))).toThrow('no reservation');
    expect(() => toCancelReservation(cancel({ reservation: null }))).toThrow('no reservation');
    expect(() => toReserveNow(cancel())).toThrow('not a ReserveNow');
    expect(() => toCancelReservation(reserve())).toThrow('not a CancelReservation');
    for (const fn of [
      () => toReserveNow(reserve({ reservation: { ...reservation, driverGroupToken: 'X'.repeat(21) } })),
      () => toReserveNow(reserve({ reservation: { ...reservation, expiresAt: 'not a date' } })),
      () => toReserveNow(reserve({ reservation: null })),
    ]) {
      expect(message(fn)).not.toContain(TOKEN);
      expect(message(fn)).not.toContain('XXXXXXXXXXXXXXXXXXXX');
    }
  });
  it('validates against the OCA schemas: a missing field or an extra one is refused', () => {
    expect(() => validateReserveNowRequest({ connectorId: 0, expiryDate: reservation.expiresAt, idTag: TOKEN })).toThrow(OutboundPayloadError); // reservationId
    expect(() => validateReserveNowRequest({ connectorId: 0, expiryDate: reservation.expiresAt, idTag: TOKEN, reservationId: 1, evseId: 1 })).toThrow(OutboundPayloadError);
    expect(() => validateCancelReservationRequest({})).toThrow(OutboundPayloadError);
    expect(() => validateCancelReservationRequest({ reservationId: 1, extra: true })).toThrow(OutboundPayloadError);
    expect(() => validateCancelReservationRequest({ reservationId: 1 })).not.toThrow();
  });
});

describe('1.6 ReserveNow and CancelReservation responses', () => {
  it('Accepted is Accepted and carries no detail', () => {
    expect(parseReserveNowResponse({ status: 'Accepted' })).toEqual({ ok: true, status: 'Accepted' });
    expect(parseCancelReservationResponse({ status: 'Accepted' })).toEqual({ ok: true, status: 'Accepted' });
  });
  it.each(['Faulted', 'Occupied', 'Rejected', 'Unavailable'])('a ReserveNow answered %s is Rejected and keeps the station\'s word', (status) => {
    expect(parseReserveNowResponse({ status })).toEqual({ ok: true, status: 'Rejected', detail: status });
  });
  it('a CancelReservation that is Rejected has no detail, and has no other status', () => {
    expect(parseCancelReservationResponse({ status: 'Rejected' })).toEqual({ ok: true, status: 'Rejected' });
    expect(parseCancelReservationResponse({ status: 'Occupied' }).ok).toBe(false);
  });
  it('treats anything outside the schema as an invalid response', () => {
    for (const bad of [{}, { status: 'Maybe' }, { status: 'Accepted', extra: 1 }, 'Accepted', null, { status: 1 }]) {
      expect(parseReserveNowResponse(bad).ok).toBe(false);
      expect(parseCancelReservationResponse(bad).ok).toBe(false);
    }
  });
  it('the remote start and stop responses are unchanged: Rejected has no detail', () => {
    expect(parseRemoteStartResponse({ status: 'Rejected' })).toEqual({ ok: true, status: 'Rejected' });
    expect(parseRemoteStopResponse({ status: 'Rejected' })).toEqual({ ok: true, status: 'Rejected' });
    expect(parseRemoteStartResponse({ status: 'Accepted' })).toEqual({ ok: true, status: 'Accepted' });
  });
});
