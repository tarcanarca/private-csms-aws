import type { CreateReservationRequest, ReservationView } from '@csms/contracts';
import { deriveDriverGroupToken, NotFoundError } from '@csms/domain-access';
import {
  applyCancelRequest,
  applyExpiry,
  calculateCapacity,
  countConflictActive,
  DEFAULT_RESERVATION_TIMINGS,
  evaluateAdmission,
  hasConflictActive,
  NO_CHANGE,
  slotsFrom16,
  slotsFrom201,
  type AdmissionRefusal,
  type ReservationRepository,
  type ReservationTimings,
  type StoredReservation,
} from '@csms/domain-reservations';
import { isOnline, type StationPolicy, type StationRepository } from '@csms/domain-stations';
import type { Logger } from '@csms/observability';
import type { AccessService } from './access-service.js';

/** Why a reservation could not be created. `reservations_disabled` comes from this service, the rest from the admission rules. */
export type ReservationRefusal = AdmissionRefusal | 'reservations_disabled';

export class ReservationRefusedError extends Error {
  constructor(readonly refusal: ReservationRefusal) {
    super(MESSAGES[refusal]);
    this.name = 'ReservationRefusedError';
  }
}

const MESSAGES: Record<ReservationRefusal, string> = {
  reservations_disabled: 'Creating reservations is not enabled',
  invalid_expiry: 'expiresAt is outside the allowed range',
  driver_inactive: 'The driver is not active',
  driver_has_reservation: 'The driver already has a reservation that is still held',
  capability_unknown: 'The station\'s reservation capability is not known yet; it is probed after each boot',
  not_supported: 'The station does not support or has disabled reservations',
  no_inventory: 'No connector of the station has been seen yet',
  no_capacity: 'The station has no free slot for another reservation',
};

/** HTTP answer for each refusal. A fixed table, so the same facts always give the same status and code. */
export const REFUSAL_HTTP: Record<ReservationRefusal, { status: number; code: string }> = {
  reservations_disabled: { status: 503, code: 'reservations_disabled' },
  invalid_expiry: { status: 422, code: 'invalid_expiry' },
  driver_inactive: { status: 422, code: 'driver_inactive' },
  driver_has_reservation: { status: 409, code: 'driver_has_reservation' },
  capability_unknown: { status: 409, code: 'reservation_capability_unknown' },
  not_supported: { status: 409, code: 'reservation_not_supported' },
  no_inventory: { status: 409, code: 'reservation_no_inventory' },
  no_capacity: { status: 409, code: 'reservation_no_capacity' },
};

/** The Idempotency-Key was already used for a different reservation request. 422. */
export class ConflictingReservationKeyError extends Error {
  constructor() {
    super('Idempotency-Key was already used with a different request');
    this.name = 'ConflictingReservationKeyError';
  }
}

/** The reservation was consumed or has expired, so there is nothing to cancel. 409. */
export class ReservationNotCancellableError extends Error {
  constructor(readonly why: 'consumed' | 'expired') {
    super(why === 'consumed' ? 'The reservation was already used by a session' : 'The reservation has expired');
    this.name = 'ReservationNotCancellableError';
  }
}

const MAX_VERSION_RETRIES = 5;

export interface ReservationServiceOptions {
  enabled: boolean;
  timings?: Pick<ReservationTimings, 'expiryMinSeconds' | 'expiryMaxSeconds'>;
  clock?: () => Date;
}

export interface ReservationResult {
  reservation: ReservationView;
  /** False when the Idempotency-Key matched an existing reservation. */
  created: boolean;
}

/** Operator view of a stored reservation. The driver group token is deliberately not part of it. */
export function toReservationView(r: StoredReservation): ReservationView {
  return {
    id: r.id,
    stationId: r.stationId,
    driverId: r.driverId,
    wireReservationId: r.wireReservationId,
    lifecycle: r.state.lifecycle,
    enforcement: r.state.enforcement,
    expiresAt: r.expiresAt,
    availabilityBasis: r.availabilityBasis,
    availabilityObservedAt: r.availabilityObservedAt,
    lastChargerStatus: r.lastChargerStatus as ReservationView['lastChargerStatus'],
    consumedSessionId: r.consumedSessionId,
    rowVersion: r.rowVersion,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

const sameRequest = (r: StoredReservation, stationId: string, req: CreateReservationRequest): boolean =>
  r.stationId === stationId && r.driverId === req.driverId && new Date(r.expiresAt).getTime() === new Date(req.expiresAt).getTime();

/** The older of the observation times that are known: how stale the facts behind an admission can be. */
function oldest(...times: Array<string | null>): string | null {
  const known = times.filter((t): t is string => t !== null);
  return known.length === 0 ? null : known.reduce((a, b) => (new Date(a).getTime() <= new Date(b).getTime() ? a : b));
}

/**
 * Operator reservations (ADR 0009 D4, D10). Creating one takes the driver lock, then the station row lock, reads what it
 * needs under them, decides, and writes the reservation, its `ReserveNow` command and the outbox row in one transaction.
 * Nothing is sent from here: the Coordinator and the gateway deliver the command, and only the charger's answer confirms.
 */
export class ReservationService {
  private readonly timings: Pick<ReservationTimings, 'expiryMinSeconds' | 'expiryMaxSeconds'>;
  private readonly clock: () => Date;

  constructor(
    private readonly repo: ReservationRepository,
    private readonly access: Pick<AccessService, 'getDriver'>,
    private readonly stations: Pick<StationRepository, 'getStation'>,
    private readonly policy: StationPolicy,
    private readonly log: Pick<Logger, 'info'> = { info: () => undefined },
    private readonly opts: ReservationServiceOptions = { enabled: false },
  ) {
    this.timings = opts.timings ?? DEFAULT_RESERVATION_TIMINGS;
    this.clock = opts.clock ?? (() => new Date());
  }

  /**
   * Idempotent on `idempotencyKey`. A replay is checked before the admission rules, so it still answers when the station has
   * filled up since, and it is compared on station, driver and expiry instant.
   */
  async create(stationId: string, idempotencyKey: string, req: CreateReservationRequest): Promise<ReservationResult> {
    if (!this.opts.enabled) throw new ReservationRefusedError('reservations_disabled');
    const station = await this.stations.getStation(stationId);
    if (!station) throw new NotFoundError('Station');

    const replay = await this.repo.withTransaction((tx) => tx.findByIdempotencyKey(idempotencyKey));
    if (replay) return this.replayed(replay, stationId, req);

    const driver = await this.access.getDriver(req.driverId);
    if (!driver) throw new NotFoundError('Driver');
    const now = this.clock();
    const expiresAt = new Date(req.expiresAt);

    const result = await this.repo.withTransaction(async (tx) => {
      // Lock order (ADR 0009 D14): the driver (advisory, creation only), then the station row, then reservation rows.
      await tx.lockDriverForReservations(req.driverId);
      if (!(await tx.lockStationForReservations(stationId))) throw new NotFoundError('Station');

      // A concurrent create with the same key committed while this one waited for the locks: answer with that one.
      const raced = await tx.findByIdempotencyKey(idempotencyKey);
      if (raced) return { reservation: raced, created: false };

      const facts = await tx.readStationFacts(stationId);
      if (!facts) throw new NotFoundError('Station');

      const slots = facts.protocolVersion === '1.6' ? slotsFrom16(facts.connectors) : facts.protocolVersion === '2.0.1' ? slotsFrom201(facts.evseConnectors) : [];
      const atStation = await tx.listOpenForStation(stationId);
      const ofDriver = await tx.listOpenForDriver(req.driverId);
      const admission = evaluateAdmission({
        now,
        expiresAt,
        timings: this.timings,
        driverActive: driver.active,
        driverHasConflictActive: hasConflictActive(ofDriver, now),
        capability: facts.capability,
        capacity: calculateCapacity({ slots, occupiedSlotIds: facts.occupiedSlotIds, reservedCount: countConflictActive(atStation, now) }),
      });
      if (!admission.admitted) throw new ReservationRefusedError(admission.refusal);

      const inserted = await tx.insertReservation(
        {
          requestIdempotencyKey: idempotencyKey,
          stationId,
          driverId: req.driverId,
          driverGroupToken: deriveDriverGroupToken(req.driverId),
          expiresAt: expiresAt.toISOString(),
          // When the station is not online, the capacity and capability are what it last reported (D10). Online means
          // connected now (read under the station lock) and seen recently. A disconnect report refreshes last_seen_at, so
          // the time alone would call a station that just dropped `live`.
          availabilityBasis: facts.connected && isOnline(station.lastSeenAt, now, this.policy) ? 'live' : 'last_known',
          availabilityObservedAt: oldest(facts.inventoryObservedAt, facts.capabilityObservedAt),
        },
        now.toISOString(),
      );
      if (inserted.created) await tx.enqueueOperation(inserted.reservation.id, 'ReserveNow', now.toISOString());
      return inserted;
    });
    if (!result.created) return this.replayed(result.reservation, stationId, req);
    this.log.info(
      { reservationId: result.reservation.id, stationId, driverId: req.driverId, basis: result.reservation.availabilityBasis },
      'Reservation created',
    );
    return { reservation: toReservationView(result.reservation), created: true };
  }

  private replayed(existing: StoredReservation, stationId: string, req: CreateReservationRequest): ReservationResult {
    if (!sameRequest(existing, stationId, req)) throw new ConflictingReservationKeyError();
    return { reservation: toReservationView(existing), created: false };
  }

  /**
   * Operator cancellation (ADR 0009 D11, D12). Idempotent: cancelling a cancelled reservation answers it unchanged.
   * Under the station lock, so it cannot interleave with a claim of its `ReserveNow` or a session that consumes it:
   * - never claimed (nothing reached the charger): cancelled at once, its `ReserveNow` abandoned, no CALL;
   * - claimed, or confirmed, or unknown: `CancelPending` and exactly one `CancelReservation`. It keeps its slot and its
   *   driver's limit until the charger accepts the cancellation or the original expiry passes.
   * A consumed or expired reservation cannot be cancelled.
   */
  async cancel(id: string): Promise<ReservationView> {
    const known = await this.repo.withTransaction((tx) => tx.findById(id));
    if (!known) throw new NotFoundError('Reservation');
    const now = this.clock();
    const at = now.toISOString();
    const result = await this.repo.withTransaction(async (tx) => {
      if (!(await tx.lockStationForReservations(known.stationId))) throw new NotFoundError('Station');
      for (let attempt = 0; attempt < MAX_VERSION_RETRIES; attempt++) {
        const r = await tx.findById(id);
        if (!r) throw new NotFoundError('Reservation');
        if (r.state.lifecycle === 'Cancelled') return { reservation: r, changed: false };
        if (r.state.lifecycle === 'Consumed') throw new ReservationNotCancellableError('consumed');
        if (r.state.lifecycle === 'Expired' || now.getTime() >= new Date(r.expiresAt).getTime()) throw new ReservationNotCancellableError('expired');
        const decision = applyCancelRequest(r.state, await tx.reserveNowWasClaimed(id));
        if (decision.next === NO_CHANGE) throw new ReservationNotCancellableError('expired');
        // Command first, then reservation: the row order of the outcome path.
        if (!decision.sendCancel) await tx.abandonReserveNow(id, at);
        // The reservation changed under us (an outcome arrived): look again.
        if (!(await tx.setState(id, decision.next, r.rowVersion, at))) continue;
        if (decision.sendCancel) await tx.enqueueOperation(id, 'CancelReservation', at);
        return { reservation: (await tx.findById(id))!, changed: true, sendCancel: decision.sendCancel };
      }
      throw new Error(`Reservation ${id} changed concurrently too often (row_version)`);
    });
    if (result.changed) this.log.info({ reservationId: id, stationId: known.stationId, sendCancel: result.sendCancel }, 'Reservation cancelled');
    return toReservationView(result.reservation);
  }

  /**
   * Closes reservations past their expiry (ADR 0009 D11): the original expiry is the physical release boundary, so the
   * lifecycle becomes Expired (or the charger status of a cancelled one is closed). Idempotent and safe on several
   * Coordinator replicas: each row is moved by an optimistic update, and a lost race is simply done by the next sweep.
   * The capacity rules already ignore a reservation past its expiry, so this changes what operators see, not what is admitted.
   */
  async sweepExpired(limit = 200): Promise<number> {
    const now = this.clock();
    const at = now.toISOString();
    const due = await this.repo.withTransaction((tx) => tx.listDue(at, limit));
    let moved = 0;
    for (const r of due) {
      moved += await this.repo.withTransaction(async (tx) => {
        const current = await tx.findById(r.id);
        if (!current) return 0;
        const next = applyExpiry(current.state, now, new Date(current.expiresAt));
        if (next === NO_CHANGE) return 0;
        return (await tx.setState(current.id, next, current.rowVersion, at)) ? 1 : 0;
      });
    }
    if (moved > 0) this.log.info({ moved }, 'Reservations expired');
    return moved;
  }

  async get(id: string): Promise<ReservationView | null> {
    const r = await this.repo.withTransaction((tx) => tx.findById(id));
    return r ? toReservationView(r) : null;
  }

  async list(filter: { stationId?: string; driverId?: string; lifecycle?: ReservationView['lifecycle'] }, limit = 100): Promise<ReservationView[]> {
    const rows = await this.repo.withTransaction((tx) => tx.list(filter, limit));
    return rows.map(toReservationView);
  }
}
