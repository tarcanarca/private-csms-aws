/**
 * Repository port for the station module (rule P1, ADR 0003).
 * Application code depends on these interfaces; `packages/persistence` implements them.
 * Anything that needs the per-station row lock (ADR 0002) is reachable only through a StationTx,
 * so the lock cannot be taken outside a transaction.
 */
import type {
  OcppVersion,
  ReservationCapabilityReport,
  ReservationCapabilityResult,
  ReservationCapabilityView,
  BootDecision,
  BootRequest,
  ConnectivityEvent,
  ConnectivityResult,
  RegistrationStatus,
  StationView,
} from '@csms/contracts';
import type { KnownStation } from './index.js';

/** A station as stored. `online` is derived by the service from `lastSeenAt`, so it is not stored. */
export type StationRecord = Omit<StationView, 'online'>;

export class StationAlreadyExistsError extends Error {
  constructor(stationId: string) {
    super(`Station ${stationId} already exists`);
    this.name = 'StationAlreadyExistsError';
  }
}

export interface StationTx {
  /** `SELECT ... FOR UPDATE` on the station row (L1). Null when the station is unknown. */
  lockStation(stationId: string): Promise<KnownStation | null>;
  findBootDecision(stationId: string, connectionId: string, ocppMessageId: string): Promise<BootDecision | null>;
  /** Append boot evidence and update the station's current state. Caller holds the lock. */
  recordBoot(req: BootRequest, decision: BootDecision): Promise<void>;
}

export interface StationRepository {
  /** Resolves only after COMMIT; that is the durability boundary callers acknowledge on. */
  withTransaction<T>(work: (tx: StationTx) => Promise<T>): Promise<T>;
  getCredentialHash(stationId: string): Promise<string | null>;
  insertStation(stationId: string, status: RegistrationStatus, credentialHash: string): Promise<StationRecord>;
  getStation(stationId: string): Promise<StationRecord | null>;
  listStations(limit: number, after?: string): Promise<StationRecord[]>;
  /**
   * Single atomic statement. Null when the station does not exist. A non-stale `connected` report increments the
   * fencing epoch in the same UPDATE that sets the connection and returns it as `connectionEpoch`; a stale one
   * returns `superseded`. Other events return `{ recorded: true }`.
   */
  recordConnectivity(stationId: string, event: ConnectivityEvent): Promise<ConnectivityResult | null>;
}

/**
 * What the capacity calculation needs to know about a station's slots (ADR 0009 D3). Raw facts only: the rules that turn
 * them into slots and remaining capacity live in `@csms/domain-reservations`.
 */
export interface CapacityFacts {
  /** From the last accepted boot. Null before the first one, and then there are no slots. */
  protocolVersion: OcppVersion | null;
  /** OCPP 1.6 connectors seen so far, with their last status. */
  connectors: Array<{ connectorId: number; status: string | null }>;
  /** OCPP 2.0.1 connectors on EVSEs seen so far, with their last status. */
  evseConnectors: Array<{ evseId: number; connectorId: number; status: string | null }>;
  /** Ids of the slots with an Active session: 1.6 connector ids, or 2.0.1 EVSE ids. */
  occupiedSlotIds: number[];
  /** Latest status time among the connectors above. Null when none has a status. */
  observedAt: string | null;
}

/** Reservation capability and slot facts of a station (ADR 0009 D3, D9). Separate from StationRepository on purpose. */
export interface StationCapabilityRepository {
  /**
   * Stores the probe report and, when it is applicable, makes it the station's current capability, in one transaction.
   * Idempotent on (station, connection, OCPP message id). Null when the station does not exist.
   * - A report from a connection that is not the station's current one is kept as evidence only (`applied: false`).
   * - A failed probe updates the probe health but never the last observation.
   * - A probe older than the last applied one changes nothing.
   */
  recordReservationCapability(stationId: string, report: ReservationCapabilityReport): Promise<ReservationCapabilityResult | null>;
  /** `Unknown` with no observation when the station was never probed (or does not exist). */
  getReservationCapability(stationId: string): Promise<ReservationCapabilityView>;
  /** Null when the station does not exist. */
  getCapacityFacts(stationId: string): Promise<CapacityFacts | null>;
}
