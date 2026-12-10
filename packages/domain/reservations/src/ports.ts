/**
 * Repository port for the reservation module (rule P1, ADR 0003, ADR 0009). Application code depends on this
 * interface; `packages/persistence` implements it in a later pull request.
 */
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

export interface ReservationTx {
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
  /** The driver's reservations that are not terminal, at any station. */
  listOpenForDriver(driverId: string): Promise<StoredReservation[]>;
  /**
   * Creates the command that carries `operation` to the station, and its outbox row, in this transaction (ADR 0009 D12).
   * The command expires with the reservation. Idempotent: a reservation has at most one ReserveNow and one CancelReservation,
   * so a second call returns the first (`created: false`).
   */
  enqueueOperation(reservationId: string, operation: ReservationOperation, now: string): Promise<{ commandId: string; created: boolean }>;
  /** Optimistic state change; false when `expectedRowVersion` no longer matches. */
  setState(id: string, next: ReservationState, expectedRowVersion: number, now: string): Promise<boolean>;
}

export interface ReservationRepository {
  /** Resolves only after COMMIT. */
  withTransaction<T>(work: (tx: ReservationTx) => Promise<T>): Promise<T>;
}
