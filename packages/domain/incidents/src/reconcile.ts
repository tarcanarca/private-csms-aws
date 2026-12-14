import { CONDITION_CLEARED, INCIDENT_CATALOG, SYSTEM_ACTOR, type IncidentType, type StoredIncident } from './incident.js';
import type { DetectedCondition, IncidentDetectionRepository, IncidentRepository } from './ports.js';

/** Defaults are the author's choice, not validated against real stations or operators (ADR 0010 D8). */
export interface IncidentThresholds {
  /** No sign of life for this long. */
  stationOfflineSeconds: number;
  /** An active session received no event for this long. */
  sessionStaleSeconds: number;
  /** A stored `Ended` behind a missing seqNo is given this long to be filled before it is an incident. */
  sequenceGapGraceSeconds: number;
  /** A reservation's charger status stays Unknown this long. */
  reservationUnknownSeconds: number;
}

export const DEFAULT_INCIDENT_THRESHOLDS: IncidentThresholds = {
  stationOfflineSeconds: 900,
  sessionStaleSeconds: 21_600,
  sequenceGapGraceSeconds: 600,
  reservationUnknownSeconds: 900,
};

export interface TypeReconcileResult {
  /** Conditions found true in this run. */
  detected: number;
  /** New incidents opened. */
  opened: number;
  /** Incidents resolved because the condition stopped holding. */
  resolved: number;
}
export type ReconcileResult = Record<IncidentType, TypeReconcileResult>;

export interface ReconcileEvents {
  opened?(incident: StoredIncident): void;
  resolved?(incident: StoredIncident): void;
}

const ago = (now: Date, seconds: number) => new Date(now.getTime() - seconds * 1000).toISOString();

/**
 * One detector run (ADR 0010 D8, D9). For each incident type that a detector covers: open an incident for every condition
 * found, then resolve the ones whose condition no longer holds. It only reads facts and writes incidents. It never closes or
 * infers a session and never changes a command or reservation.
 *
 * Safe to run on several replicas at once: opening is one row per (type, subject), and resolving only touches incidents that
 * no run (this one or another) saw since this run started.
 */
export async function reconcile(
  incidents: IncidentRepository,
  detection: IncidentDetectionRepository,
  thresholds: IncidentThresholds,
  clock: () => Date,
  events: ReconcileEvents = {},
): Promise<ReconcileResult> {
  const startedAt = clock();
  const runStartedAt = startedAt.toISOString();
  const detectors: Array<[IncidentType, () => Promise<DetectedCondition[]>]> = [
    ['StationOffline', () => detection.offlineStations(ago(startedAt, thresholds.stationOfflineSeconds))],
    ['StationFaulted', () => detection.faultedConnectors()],
    ['SessionStale', () => detection.staleSessions(ago(startedAt, thresholds.sessionStaleSeconds))],
    ['SessionIncomplete', () => detection.incompleteSessions(ago(startedAt, thresholds.sequenceGapGraceSeconds))],
    ['CommandIndeterminate', () => detection.indeterminateCommands()],
    ['ReservationUnknown', () => detection.unknownReservations(ago(startedAt, thresholds.reservationUnknownSeconds))],
  ];
  const result = Object.fromEntries(
    (Object.keys(INCIDENT_CATALOG) as IncidentType[]).map((t) => [t, { detected: 0, opened: 0, resolved: 0 }]),
  ) as ReconcileResult;

  for (const [type, find] of detectors) {
    const conditions = await find();
    result[type].detected = conditions.length;
    // An operator's resolution is final for subjects that are one-off things (a command, a session): see the catalogue.
    const settled = INCIDENT_CATALOG[type].finalWhenOperatorResolved
      ? await incidents.operatorResolvedSubjects(type, conditions.map((c) => c.subject))
      : new Set<string>();
    for (const c of conditions) {
      if (settled.has(c.subject)) continue;
      const { incident, created } = await incidents.openOrTouch({ type, subject: c.subject, stationId: c.stationId, details: c.details }, runStartedAt);
      if (created) {
        result[type].opened++;
        events.opened?.(incident);
      }
    }
    // Only after every condition of this type was touched, so a slow run cannot resolve what it has not got to yet.
    if (INCIDENT_CATALOG[type].autoResolve) {
      const resolved = await incidents.resolveUntouched(type, runStartedAt, clock().toISOString(), SYSTEM_ACTOR, CONDITION_CLEARED);
      result[type].resolved = resolved.length;
      for (const r of resolved) events.resolved?.(r);
    }
  }
  return result;
}
