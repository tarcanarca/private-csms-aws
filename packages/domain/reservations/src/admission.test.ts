import { describe, expect, it } from 'vitest';
import { evaluateAdmission, type AdmissionInput } from './admission.js';
import { calculateCapacity } from './capacity.js';

const NOW = new Date('2027-01-01T10:00:00Z');
const inMinutes = (m: number) => new Date(NOW.getTime() + m * 60_000);
const capacity = (usable: number, reserved = 0, occupied = 0) =>
  calculateCapacity({
    slots: Array.from({ length: usable }, (_, i) => ({ id: i + 1, usable: true })),
    occupiedSlotIds: Array.from({ length: occupied }, (_, i) => i + 1),
    reservedCount: reserved,
  });

const base = (over: Partial<AdmissionInput> = {}): AdmissionInput => ({
  now: NOW,
  expiresAt: inMinutes(60),
  timings: { expiryMinSeconds: 300, expiryMaxSeconds: 86_400 },
  driverActive: true,
  driverHasConflictActive: false,
  capability: { support: 'Supported', enabled: true },
  capacity: capacity(2),
  ...over,
});

describe('reservation admission', () => {
  it('admits when everything holds', () => {
    expect(evaluateAdmission(base())).toEqual({ admitted: true });
  });
  it('treats an unflagged capability (OCPP 1.6) as enabled', () => {
    expect(evaluateAdmission(base({ capability: { support: 'Supported', enabled: null } }))).toEqual({ admitted: true });
  });
  it('checks the expiry bounds at the edges', () => {
    expect(evaluateAdmission(base({ expiresAt: inMinutes(5) }))).toEqual({ admitted: true });
    expect(evaluateAdmission(base({ expiresAt: new Date(inMinutes(5).getTime() - 1) }))).toEqual({ admitted: false, refusal: 'invalid_expiry' });
    expect(evaluateAdmission(base({ expiresAt: inMinutes(24 * 60) }))).toEqual({ admitted: true });
    expect(evaluateAdmission(base({ expiresAt: new Date(inMinutes(24 * 60).getTime() + 1) }))).toEqual({ admitted: false, refusal: 'invalid_expiry' });
    expect(evaluateAdmission(base({ expiresAt: new Date('invalid') }))).toEqual({ admitted: false, refusal: 'invalid_expiry' });
    expect(evaluateAdmission(base({ expiresAt: inMinutes(-10) }))).toEqual({ admitted: false, refusal: 'invalid_expiry' });
  });
  it('refuses an inactive driver and a driver who already holds a reservation', () => {
    expect(evaluateAdmission(base({ driverActive: false }))).toEqual({ admitted: false, refusal: 'driver_inactive' });
    expect(evaluateAdmission(base({ driverHasConflictActive: true }))).toEqual({ admitted: false, refusal: 'driver_has_reservation' });
  });
  it('separates unknown capability from a known lack of support', () => {
    expect(evaluateAdmission(base({ capability: { support: 'Unknown', enabled: null } }))).toEqual({ admitted: false, refusal: 'capability_unknown' });
    expect(evaluateAdmission(base({ capability: { support: 'Unsupported', enabled: null } }))).toEqual({ admitted: false, refusal: 'not_supported' });
    expect(evaluateAdmission(base({ capability: { support: 'Supported', enabled: false } }))).toEqual({ admitted: false, refusal: 'not_supported' });
  });
  it('separates a missing inventory from a full station', () => {
    expect(evaluateAdmission(base({ capacity: capacity(0) }))).toEqual({ admitted: false, refusal: 'no_inventory' });
    expect(evaluateAdmission(base({ capacity: capacity(2, 2) }))).toEqual({ admitted: false, refusal: 'no_capacity' });
    expect(evaluateAdmission(base({ capacity: capacity(2, 1, 1) }))).toEqual({ admitted: false, refusal: 'no_capacity' });
    const allFaulted = calculateCapacity({ slots: [{ id: 1, usable: false }], occupiedSlotIds: [], reservedCount: 0 });
    expect(evaluateAdmission(base({ capacity: allFaulted }))).toEqual({ admitted: false, refusal: 'no_capacity' });
  });
  it('applies rules in a fixed order, so the same facts always give the same refusal', () => {
    const everythingWrong = base({
      expiresAt: inMinutes(1),
      driverActive: false,
      driverHasConflictActive: true,
      capability: { support: 'Unknown', enabled: null },
      capacity: capacity(0),
    });
    expect(evaluateAdmission(everythingWrong)).toEqual({ admitted: false, refusal: 'invalid_expiry' });
    expect(evaluateAdmission({ ...everythingWrong, expiresAt: inMinutes(60) })).toEqual({ admitted: false, refusal: 'driver_inactive' });
    expect(evaluateAdmission({ ...everythingWrong, expiresAt: inMinutes(60), driverActive: true })).toEqual({ admitted: false, refusal: 'driver_has_reservation' });
  });
});
