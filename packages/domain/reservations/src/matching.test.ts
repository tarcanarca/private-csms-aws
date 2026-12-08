import { describe, expect, it } from 'vitest';
import {
  matchReservation,
  pickAuthorizationEvidence,
  resolveDriver,
  type AuthorizationEvidence,
  type ReservationCandidate,
} from './matching.js';
import type { ReservationState } from './state.js';

const NOW = new Date('2027-01-01T10:00:00Z');
const LATER = '2027-01-01T11:00:00Z';
const PAST = '2027-01-01T09:00:00Z';

const evidence = (id: string, over: Partial<AuthorizationEvidence> = {}): AuthorizationEvidence => ({
  id,
  driverId: 'driver-a',
  expiresAt: LATER,
  consumedAt: null,
  invalidatedAt: null,
  ...over,
});
const reservation = (id: string, over: Partial<ReservationCandidate> = {}): ReservationCandidate => ({
  id,
  driverId: 'driver-a',
  wireReservationId: Number(id.replace(/\D/g, '')) || 1,
  state: { lifecycle: 'Active', enforcement: 'Confirmed' },
  expiresAt: LATER,
  ...over,
});
const state = (lifecycle: ReservationState['lifecycle'], enforcement: ReservationState['enforcement']): ReservationState => ({ lifecycle, enforcement });

describe('authorization evidence', () => {
  it('uses exactly one live authorization', () => {
    expect(pickAuthorizationEvidence([evidence('e1')], NOW)).toEqual({ kind: 'unique', evidence: evidence('e1') });
  });
  it('ignores consumed, invalidated (disconnect) and expired evidence', () => {
    const dead = [
      evidence('consumed', { consumedAt: PAST }),
      evidence('closed', { invalidatedAt: PAST }),
      evidence('expired', { expiresAt: PAST }),
      evidence('expires-now', { expiresAt: NOW.toISOString() }),
    ];
    expect(pickAuthorizationEvidence(dead, NOW)).toEqual({ kind: 'none' });
    expect(pickAuthorizationEvidence([], NOW)).toEqual({ kind: 'none' });
    expect(pickAuthorizationEvidence([...dead, evidence('live')], NOW)).toMatchObject({ kind: 'unique', evidence: { id: 'live' } });
  });
  it('never guesses between two live authorizations, even for the same driver', () => {
    expect(pickAuthorizationEvidence([evidence('e1'), evidence('e2')], NOW)).toEqual({ kind: 'ambiguous' });
    expect(pickAuthorizationEvidence([evidence('e1'), evidence('e2', { driverId: 'driver-b' })], NOW)).toEqual({ kind: 'ambiguous' });
  });
});

describe('driver resolution', () => {
  it('prefers the driver of the token in the start message', () => {
    const pick = pickAuthorizationEvidence([evidence('e1', { driverId: 'driver-b' })], NOW);
    expect(resolveDriver('driver-a', pick)).toEqual({ kind: 'resolved', driverId: 'driver-a', source: 'token' });
  });
  it('falls back to a unique authorization and reports which one to consume', () => {
    const pick = pickAuthorizationEvidence([evidence('e1', { driverId: 'driver-b' })], NOW);
    expect(resolveDriver(null, pick)).toEqual({ kind: 'resolved', driverId: 'driver-b', source: 'authorization', evidenceId: 'e1' });
  });
  it('stays unresolved without evidence or with ambiguous evidence', () => {
    expect(resolveDriver(null, { kind: 'none' })).toEqual({ kind: 'unresolved', reason: 'no_evidence' });
    expect(resolveDriver(null, { kind: 'ambiguous' })).toEqual({ kind: 'unresolved', reason: 'ambiguous_authorization' });
  });
});

describe('reservation matching', () => {
  const at = (over: Partial<Parameters<typeof matchReservation>[0]>) =>
    matchReservation({ now: NOW, driverId: 'driver-a', wireReservationId: null, reservations: [], ...over });

  describe('with the wire reservation id', () => {
    it('consumes the reservation of the same driver', () => {
      expect(at({ wireReservationId: 7, reservations: [reservation('r1', { wireReservationId: 7 })] })).toEqual({
        kind: 'consume', reservationId: 'r1', evidence: 'wireReservationId',
      });
    });
    it('does not guess when the id is unknown, even if the driver has another reservation', () => {
      expect(at({ wireReservationId: 99, reservations: [reservation('r1', { wireReservationId: 7 })] })).toEqual({ kind: 'none', reason: 'unknown_reservation_id' });
    });
    it('refuses another driver and a start without driver evidence', () => {
      const r = [reservation('r1', { wireReservationId: 7 })];
      expect(at({ wireReservationId: 7, driverId: 'driver-b', reservations: r })).toEqual({ kind: 'none', reason: 'driver_mismatch' });
      expect(at({ wireReservationId: 7, driverId: null, reservations: r })).toEqual({ kind: 'none', reason: 'driver_unknown' });
    });
    it('refuses a reservation that can no longer be consumed', () => {
      for (const s of [state('Cancelled', 'CancelPending'), state('Consumed', 'Confirmed'), state('Expired', 'Cancelled'), state('Active', 'Rejected')]) {
        expect(at({ wireReservationId: 7, reservations: [reservation('r1', { wireReservationId: 7, state: s })] })).toEqual({ kind: 'none', reason: 'not_consumable' });
      }
      expect(at({ wireReservationId: 7, reservations: [reservation('r1', { wireReservationId: 7, expiresAt: NOW.toISOString() })] })).toEqual({ kind: 'none', reason: 'not_consumable' });
    });
  });

  describe('without the wire reservation id', () => {
    it('infers the single reservation of the driver at the station', () => {
      expect(at({ reservations: [reservation('r1'), reservation('r2', { driverId: 'driver-b' })] })).toEqual({
        kind: 'consume', reservationId: 'r1', evidence: 'inferred',
      });
    });
    it('can infer a reservation that is still Pending or Unknown', () => {
      for (const s of [state('Active', 'Pending'), state('Active', 'Unknown')]) {
        expect(at({ reservations: [reservation('r1', { state: s })] })).toMatchObject({ kind: 'consume', reservationId: 'r1' });
      }
    });
    it('finds nothing without a driver or without a consumable reservation', () => {
      expect(at({ driverId: null, reservations: [reservation('r1')] })).toEqual({ kind: 'none', reason: 'driver_unknown' });
      expect(at({ reservations: [] })).toEqual({ kind: 'none', reason: 'no_reservation' });
      expect(at({ reservations: [reservation('r1', { driverId: 'driver-b' })] })).toEqual({ kind: 'none', reason: 'no_reservation' });
      expect(at({ reservations: [reservation('r1', { state: state('Consumed', 'Confirmed') }), reservation('r2', { state: state('Active', 'Rejected') })] })).toEqual({ kind: 'none', reason: 'no_reservation' });
    });
    it('refuses to choose between two reservations of one driver', () => {
      expect(at({ reservations: [reservation('r1'), reservation('r2')] })).toEqual({ kind: 'none', reason: 'ambiguous' });
    });
  });
});
