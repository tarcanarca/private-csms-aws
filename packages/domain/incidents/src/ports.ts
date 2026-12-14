import type { IncidentDetails, IncidentSeverity, IncidentState, IncidentType, StoredIncident } from './incident.js';
import type { OpenIncidentCount } from './summary.js';

export interface NewIncident {
  type: IncidentType;
  subject: string;
  stationId: string | null;
  details: IncidentDetails;
}

export interface IncidentCursor {
  detectedAt: string;
  id: string;
}

export interface IncidentListFilter {
  state?: IncidentState;
  type?: IncidentType;
  severity?: IncidentSeverity;
  stationId?: string;
  limit: number;
  /** Newest first; continue after this position. */
  before?: IncidentCursor;
}

/** The persisted part of a transition (rule L2: applied only if `rowVersion` is still the one that was read). */
export type IncidentUpdate = Pick<
  StoredIncident,
  'state' | 'acknowledgedAt' | 'acknowledgedBy' | 'resolvedAt' | 'resolvedBy' | 'resolution'
>;

/** Repository port for incidents (rule P1). `packages/persistence` implements it; `InMemoryIncidentRepository` is the test fake. */
export interface IncidentRepository {
  /**
   * Opens an incident, or, if an unresolved one of the same type and subject exists, marks it seen again (`lastSeenAt`) and
   * refreshes its details. Safe under concurrency: one row per (type, subject) among unresolved incidents.
   */
  openOrTouch(incident: NewIncident, now: string): Promise<{ incident: StoredIncident; created: boolean }>;
  /**
   * Resolves unresolved incidents of `type` that no detector run touched since `runStartedAt`: their condition stopped holding.
   * Returns the incidents it resolved.
   */
  resolveUntouched(type: IncidentType, runStartedAt: string, now: string, by: string, reason: string): Promise<StoredIncident[]>;
  /** Which of `subjects` have an incident of `type` that an operator (not the system) resolved. */
  operatorResolvedSubjects(type: IncidentType, subjects: string[]): Promise<Set<string>>;
  get(id: string): Promise<StoredIncident | null>;
  list(filter: IncidentListFilter): Promise<StoredIncident[]>;
  /** Persists a transition if the row version is unchanged. Returns null when it was not (someone else changed the row). */
  update(id: string, expectedRowVersion: number, update: IncidentUpdate, now: string): Promise<StoredIncident | null>;
  /** Unresolved incidents grouped by type and severity (for the open-incident gauge). */
  countOpen(): Promise<OpenIncidentCount[]>;
}

/** A thing a detector found: the subject it is about, and the specifics. */
export interface DetectedCondition {
  subject: string;
  stationId: string | null;
  details: IncidentDetails;
}

/**
 * Read-only queries behind the detectors. They never write: reconciliation only detects (ADR 0010 D9). Every `before`
 * argument is an ISO instant; a row qualifies when the thing it measures is older than that.
 */
export interface IncidentDetectionRepository {
  /** Accepted stations seen before whose last sign of life is older than `seenBefore`. Never-seen stations are not outages. */
  offlineStations(seenBefore: string): Promise<DetectedCondition[]>;
  /** Connectors (1.6) and EVSE connectors (2.0.1) that report a fault. */
  faultedConnectors(): Promise<DetectedCondition[]>;
  /** Active sessions whose last event was received before `inactiveBefore`. */
  staleSessions(inactiveBefore: string): Promise<DetectedCondition[]>;
  /** 2.0.1 sessions whose `Ended` was stored before `endedBefore` and is still not applied. */
  incompleteSessions(endedBefore: string): Promise<DetectedCondition[]>;
  /** Commands in state Indeterminate. */
  indeterminateCommands(): Promise<DetectedCondition[]>;
  /** Reservations whose charger status has been Unknown since before `unknownBefore`. */
  unknownReservations(unknownBefore: string): Promise<DetectedCondition[]>;
}
