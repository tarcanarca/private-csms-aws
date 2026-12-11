/**
 * Repository port for the reservation module (rule P1, ADR 0003, ADR 0009). Application code depends on this
 * interface; `packages/persistence` implements it.
 */
import type { CapabilitySnapshot } from './admission.js';
import type { Connector16, EvseConnector201 } from './capacity.js';
import type { ReservationState } from './state.js';

/** The two operations that reach a station for a reservation. */
export type ReservationOperation = 'ReserveNow' | 'CancelReservation';

/** Whether the station was connected when the reservation was admitted. Offline admission uses last-known facts. */
export type AvailabilityBasis = 'live' | 'last_known';

export interface StoredReservation {
  /** Internal id. Never sent to a charger. */
  id: string;
  requestIdempotencyKey: string;
  stationId: string;
  driverId: string;
  /** The opaque token sent to the charger in place of an RFID. Pseudonymous: keep it out of ordinary logs. */
  driverGroupToken: string;
  /** The positive integer the charger knows the reservation by. Unique per station, stable across attempts. */
  wireReservationId: number;
  state: ReservationState;
  expiresAt: string;
  availabilityBasis: AvailabilityBasis;
  /** When the capacity and capability facts used at admission were observed. */
  availabilityObservedAt: string | null;
  /** Last charger status word (for example Occupied), from a fixed set. Never free text from the charger. */
  lastChargerStatus: string | null;
  consumedSessionId: string | null;
  /** Optimistic lock (L2). */
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
}

export type NewReservation = Pick<
  StoredReservation,
  'requestIdempotencyKey' | 'stationId' | 'driverId' | 'driverGroupToken' | 'expiresAt' | 'availabilityBasis' | 'availabilityObservedAt'
>;

/**
 * What the admission decision needs to know about a station, read in the admission transaction under the station lock.
 * Inventory and status are what the station last reported; nothing here says the station is online now.
 */
export interface StationReservationFacts {
  /** From the last accepted boot. Null before the first one, and then there are no slots. */
  protocolVersion: '1.6' | '2.0.1' | null;
  /**
   * Control has a current connection for the station (`connected_connection_id`). False once its disconnect was recorded.
   * A recent `last_seen_at` alone is not enough for a `live` admission: the disconnect report itself sets it.
   */
  connected: boolean;
  connectors: Connector16[];
  evseConnectors: EvseConnector201[];
  /** Ids of slots with an Active session: 1.6 connector ids, or 2.0.1 EVSE ids. */
  occupiedSlotIds: number[];
  /** Latest status time among the connectors. Null when none has a status. */
  inventoryObservedAt: string | null;
  /** The last successful capability probe, however old. */
  capability: CapabilitySnapshot;
  capabilityObservedAt: string | null;
}

export interface ReservationFilter {
  stationId?: string;
  driverId?: string;
  lifecycle?: ReservationState['lifecycle'];
}

export interface ReservationTx {
  /**
   * Transaction-scoped advisory lock on the driver (`pg_advisory_xact_lock`), taken BEFORE the station lock by creation only.
   * It serializes one driver's creates across stations, because the one-reservation-per-driver rule spans stations and no
   * single station lock covers it. Nothing else takes it, so it cannot deadlock with the station, reservation, session
   * order of ADR 0009 D14.
   */
  lockDriverForReservations(driverId: string): Promise<void>;
  /**
   * `SELECT ... FOR UPDATE` on the station row (L1), taken first in every transaction that changes reservations or
   * starts a session (lock order in ADR 0009). Returns false when the station is unknown. Does not change `lockStation()`.
   */
  lockStationForReservations(stationId: string): Promise<boolean>;
  /** Idempotent on `requestIdempotencyKey`: `created` is false when the key already existed. Allocates the wire id. */
  insertReservation(reservation: NewReservation, now: string): Promise<{ reservation: StoredReservation; created: boolean }>;
  findById(id: string): Promise<StoredReservation | null>;
  findByIdempotencyKey(key: string): Promise<StoredReservation | null>;
  /** All reservations of the station, newest first. The caller filters by state. */
  listForStation(stationId: string): Promise<StoredReservation[]>;
  /** The driver's reservations that are not finished, at any station. The caller applies `isConflictActive` with a clock. */
  listOpenForDriver(driverId: string): Promise<StoredReservation[]>;
  /** The station's reservations that are not finished. The caller applies `isConflictActive` with a clock. */
  listOpenForStation(stationId: string): Promise<StoredReservation[]>;
  /** Operator list, newest first, at most `limit` rows. */
  list(filter: ReservationFilter, limit: number): Promise<StoredReservation[]>;
  /** Null when the station does not exist. */
  readStationFacts(stationId: string): Promise<StationReservationFacts | null>;
  /**
   * Creates the command that carries `operation` to the station, and its outbox row, in this transaction (ADR 0009 D12).
   * The command expires with the reservation. Idempotent: a reservation has at most one ReserveNow and one CancelReservation,
   * so a second call returns the first (`created: false`).
   */
  enqueueOperation(reservationId: string, operation: ReservationOperation, now: string): Promise<{ commandId: string; created: boolean }>;
  /** Optimistic state change; false when `expectedRowVersion` no longer matches. */
  setState(id: string, next: ReservationState, expectedRowVersion: number, now: string): Promise<boolean>;
  /**
   * A session used the reservation: sets the new state and `consumed_session_id` in one optimistic update. False when
   * `expectedRowVersion` no longer matches, and then nothing changed.
   */
  consume(id: string, sessionId: string, next: ReservationState, expectedRowVersion: number, now: string): Promise<boolean>;
  /**
   * The reservation will never be sent: marks its still-`Queued` `ReserveNow` command `Failed`. A command that was claimed
   * is left alone. Call it BEFORE changing the reservation, so the row order is command, then reservation, like the outcome path.
   */
  abandonReserveNow(reservationId: string, now: string): Promise<void>;
  /** True once a `ReserveNow` for the reservation was claimed (an attempt exists): from then on the charger may hold it. */
  reserveNowWasClaimed(reservationId: string): Promise<boolean>;
  /** Reservations past their expiry whose state `applyExpiry` would still change, oldest first. */
  listDue(now: string, limit: number): Promise<StoredReservation[]>;
}

export interface ReservationRepository {
  /** Resolves only after COMMIT. */
  withTransaction<T>(work: (tx: ReservationTx) => Promise<T>): Promise<T>;
}
