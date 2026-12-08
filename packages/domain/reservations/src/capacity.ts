/**
 * Station capacity for reservations (ADR 0009). Pure.
 *
 *   usable discovered slots - slots occupied by active sessions - conflict-active reservations = remaining
 *
 * A slot is one OCPP 1.6 connector (connector 0 is the station as a whole and never counts) or one OCPP 2.0.1 EVSE
 * (several connectors of one EVSE are one slot, because only one of them can charge at a time).
 * Only an explicit `Unavailable` or `Faulted` status makes a slot unusable. A missing or unknown status does not, because
 * absence of evidence is not evidence of a fault.
 */

export interface Slot {
  /** 1.6 connector id, or 2.0.1 EVSE id. Always greater than zero. */
  id: number;
  usable: boolean;
}

const UNUSABLE_STATUSES: ReadonlySet<string> = new Set(['Unavailable', 'Faulted']);
const isUnusable = (status: string | null): boolean => status !== null && UNUSABLE_STATUSES.has(status);

export interface Connector16 {
  connectorId: number;
  status: string | null;
}
export interface EvseConnector201 {
  evseId: number;
  connectorId: number;
  status: string | null;
}

/** OCPP 1.6: one slot per discovered connector greater than zero. */
export function slotsFrom16(connectors: readonly Connector16[]): Slot[] {
  const byId = new Map<number, Slot>();
  for (const c of connectors) {
    if (c.connectorId < 1) continue;
    byId.set(c.connectorId, { id: c.connectorId, usable: !isUnusable(c.status) });
  }
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

/** OCPP 2.0.1: one slot per discovered EVSE greater than zero. It is unusable only when every connector on it is. */
export function slotsFrom201(connectors: readonly EvseConnector201[]): Slot[] {
  const byEvse = new Map<number, Array<string | null>>();
  for (const c of connectors) {
    if (c.evseId < 1) continue;
    byEvse.set(c.evseId, [...(byEvse.get(c.evseId) ?? []), c.status]);
  }
  return [...byEvse.entries()]
    .map(([id, statuses]) => ({ id, usable: !statuses.every(isUnusable) }))
    .sort((a, b) => a.id - b.id);
}

export interface CapacityInput {
  slots: readonly Slot[];
  /** Slot ids with an Active session. Ids that are not a discovered slot are ignored. */
  occupiedSlotIds: Iterable<number>;
  /** Reservations that are conflict-active at the station. */
  reservedCount: number;
}

export interface Capacity {
  /** Slots discovered at all. Zero means the inventory is empty or unknown. */
  discovered: number;
  /** Discovered slots that are not explicitly unavailable or faulted. */
  usable: number;
  /** Usable slots with an active session. */
  occupied: number;
  reserved: number;
  /** Never negative. */
  remaining: number;
  /** True when sessions and reservations together exceed the usable slots (status moved after admission). */
  overbooked: boolean;
}

export function calculateCapacity(input: CapacityInput): Capacity {
  const usableIds = new Set(input.slots.filter((s) => s.usable).map((s) => s.id));
  const occupied = new Set([...input.occupiedSlotIds].filter((id) => usableIds.has(id))).size;
  const reserved = Math.max(0, Math.floor(input.reservedCount));
  const free = usableIds.size - occupied - reserved;
  return {
    discovered: input.slots.length,
    usable: usableIds.size,
    occupied,
    reserved,
    remaining: Math.max(0, free),
    overbooked: free < 0,
  };
}
