/**
 * Repository port for the station module (rule P1, ADR 0003).
 * Application code depends on these interfaces; `packages/persistence` implements them.
 * Anything that needs the per-station row lock (ADR 0002) is reachable only through a StationTx,
 * so the lock cannot be taken outside a transaction.
 */
import type {
  BootDecision,
  BootRequest,
  ConnectivityEvent,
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
  /** Single atomic statement. Returns false when the station does not exist. */
  recordConnectivity(stationId: string, event: ConnectivityEvent): Promise<boolean>;
}
