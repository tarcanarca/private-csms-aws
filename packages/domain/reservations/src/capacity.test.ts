import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { calculateCapacity, slotsFrom16, slotsFrom201, type Slot } from './capacity.js';

const usable = (...ids: number[]): Slot[] => ids.map((id) => ({ id, usable: true }));

describe('slots from OCPP 1.6 connectors', () => {
  it('never counts connector 0, which is the station as a whole', () => {
    expect(slotsFrom16([{ connectorId: 0, status: 'Available' }, { connectorId: 1, status: 'Available' }])).toEqual([{ id: 1, usable: true }]);
  });
  it('only explicit Unavailable or Faulted makes a connector unusable', () => {
    const slots = slotsFrom16([
      { connectorId: 1, status: 'Faulted' },
      { connectorId: 2, status: 'Unavailable' },
      { connectorId: 3, status: null },
      { connectorId: 4, status: 'Charging' },
      { connectorId: 5, status: 'Reserved' },
    ]);
    expect(slots.map((s) => s.usable)).toEqual([false, false, true, true, true]);
  });
});

describe('slots from OCPP 2.0.1 EVSE connectors', () => {
  it('counts one slot per EVSE, however many connectors it has', () => {
    const slots = slotsFrom201([
      { evseId: 1, connectorId: 1, status: 'Available' },
      { evseId: 1, connectorId: 2, status: 'Available' },
      { evseId: 2, connectorId: 1, status: 'Available' },
    ]);
    expect(slots).toEqual([{ id: 1, usable: true }, { id: 2, usable: true }]);
  });
  it('an EVSE is unusable only when every connector on it is explicitly unavailable or faulted', () => {
    const slots = slotsFrom201([
      { evseId: 1, connectorId: 1, status: 'Faulted' },
      { evseId: 1, connectorId: 2, status: 'Unavailable' },
      { evseId: 2, connectorId: 1, status: 'Faulted' },
      { evseId: 2, connectorId: 2, status: 'Available' },
      { evseId: 3, connectorId: 1, status: 'Faulted' },
      { evseId: 3, connectorId: 2, status: null },
    ]);
    expect(slots.map((s) => s.usable)).toEqual([false, true, true]);
  });
  it('ignores EVSE 0, which is the station as a whole', () => {
    expect(slotsFrom201([{ evseId: 0, connectorId: 0, status: 'Available' }])).toEqual([]);
  });
});

describe('capacity', () => {
  it('subtracts active sessions and reservations from usable slots', () => {
    const c = calculateCapacity({ slots: usable(1, 2, 3, 4), occupiedSlotIds: [1], reservedCount: 2 });
    expect(c).toEqual({ discovered: 4, usable: 4, occupied: 1, reserved: 2, remaining: 1, overbooked: false });
  });
  it('a three-slot station admits three reservations and not a fourth', () => {
    const remaining = (reserved: number) => calculateCapacity({ slots: usable(1, 2, 3), occupiedSlotIds: [], reservedCount: reserved }).remaining;
    expect([0, 1, 2, 3].map(remaining)).toEqual([3, 2, 1, 0]);
  });
  it('a consumed reservation frees its slot for another one', () => {
    const slots = usable(1, 2, 3);
    expect(calculateCapacity({ slots, occupiedSlotIds: [], reservedCount: 3 }).remaining).toBe(0);
    // One reservation became a session: it no longer counts as a reservation but its slot is now occupied.
    expect(calculateCapacity({ slots, occupiedSlotIds: [2], reservedCount: 2 }).remaining).toBe(0);
    // That session ended.
    expect(calculateCapacity({ slots, occupiedSlotIds: [], reservedCount: 2 }).remaining).toBe(1);
  });
  it('an unusable slot is not counted again as occupied', () => {
    const slots: Slot[] = [{ id: 1, usable: false }, { id: 2, usable: true }];
    expect(calculateCapacity({ slots, occupiedSlotIds: [1], reservedCount: 0 })).toMatchObject({ usable: 1, occupied: 0, remaining: 1 });
  });
  it('ignores sessions on slots that were never discovered, and counts a repeated slot once', () => {
    expect(calculateCapacity({ slots: usable(1), occupiedSlotIds: [1, 1, 9], reservedCount: 0 })).toMatchObject({ occupied: 1, remaining: 0 });
  });
  it('reports an empty inventory and an overbooked station without going negative', () => {
    expect(calculateCapacity({ slots: [], occupiedSlotIds: [], reservedCount: 0 })).toMatchObject({ discovered: 0, usable: 0, remaining: 0 });
    expect(calculateCapacity({ slots: usable(1), occupiedSlotIds: [], reservedCount: 3 })).toMatchObject({ remaining: 0, overbooked: true });
  });

  it('property: remaining is never negative, never exceeds the usable slots, and accounts for every subtraction', () => {
    const slot = fc.record({ id: fc.integer({ min: 1, max: 8 }), usable: fc.boolean() });
    fc.assert(
      fc.property(
        fc.uniqueArray(slot, { selector: (s) => s.id, maxLength: 8 }),
        fc.array(fc.integer({ min: 1, max: 10 }), { maxLength: 12 }),
        fc.integer({ min: 0, max: 12 }),
        (slots, occupiedSlotIds, reservedCount) => {
          const c = calculateCapacity({ slots, occupiedSlotIds, reservedCount });
          expect(c.remaining).toBeGreaterThanOrEqual(0);
          expect(c.remaining).toBeLessThanOrEqual(c.usable);
          expect(c.occupied).toBeLessThanOrEqual(c.usable);
          expect(c.remaining).toBe(Math.max(0, c.usable - c.occupied - c.reserved));
          expect(c.overbooked).toBe(c.usable - c.occupied - c.reserved < 0);
        },
      ),
    );
  });
});
