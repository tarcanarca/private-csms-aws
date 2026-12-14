/**
 * Operational incidents (ADR 0010 D8): a persisted record that something needs a person's attention. Pure rules, no I/O.
 *
 * Lifecycle: Open, Acknowledged, Resolved. Resolved is final: a condition that returns later opens a new incident.
 * Escalation is manual (no timer, no Escalated state).
 */

export const INCIDENT_TYPES = [
  'StationOffline',
  'StationFaulted',
  'SessionStale',
  'SessionIncomplete',
  'CommandIndeterminate',
  'ReservationUnknown',
  'InboxConflict',
] as const;
export type IncidentType = (typeof INCIDENT_TYPES)[number];

export const INCIDENT_SEVERITIES = ['warning', 'critical'] as const;
export type IncidentSeverity = (typeof INCIDENT_SEVERITIES)[number];

export const INCIDENT_STATES = ['Open', 'Acknowledged', 'Resolved'] as const;
export type IncidentState = (typeof INCIDENT_STATES)[number];

export interface IncidentTypeInfo {
  severity: IncidentSeverity;
  /**
   * The condition can be checked again, so a detector resolves the incident itself when it stops holding. `false` for a
   * fact that does not "clear" (a conflicting duplicate happened): an operator resolves it.
   */
  autoResolve: boolean;
  /**
   * An operator who resolved an incident of this type for a subject has the last word about that subject: a detector does not
   * open a new one for it while the condition still holds. True where the subject is one thing that happened (a command, a
   * session, a reservation); false where the subject can fail again later (a station, a connector), so a repeat is news.
   */
  finalWhenOperatorResolved: boolean;
  /** Fixed text. Details carry the specifics; nothing the station sent is copied into a summary. */
  summary: string;
}

export const INCIDENT_CATALOG: Record<IncidentType, IncidentTypeInfo> = {
  StationOffline: { severity: 'warning', autoResolve: true, finalWhenOperatorResolved: false, summary: 'Station has not been seen for longer than the offline threshold' },
  StationFaulted: { severity: 'warning', autoResolve: true, finalWhenOperatorResolved: false, summary: 'A connector reports a fault' },
  SessionStale: { severity: 'warning', autoResolve: true, finalWhenOperatorResolved: true, summary: 'An active session received no event for longer than the stale threshold' },
  SessionIncomplete: { severity: 'critical', autoResolve: true, finalWhenOperatorResolved: true, summary: 'A session has a missing sequence number behind its stored end' },
  CommandIndeterminate: { severity: 'warning', autoResolve: true, finalWhenOperatorResolved: true, summary: 'A remote command may or may not have been executed by the station' },
  ReservationUnknown: { severity: 'warning', autoResolve: true, finalWhenOperatorResolved: true, summary: 'The station has not confirmed whether it holds a reservation' },
  InboxConflict: { severity: 'critical', autoResolve: false, finalWhenOperatorResolved: true, summary: 'An inbound event reused an idempotency key with a different payload' },
};

export function isIncidentType(v: string): v is IncidentType {
  return (INCIDENT_TYPES as readonly string[]).includes(v);
}

/** Specifics of an incident. Plain values only, and never a raw RFID tag, group token or station-supplied free text. */
export type IncidentDetails = Record<string, string | number | boolean | null>;

export interface StoredIncident {
  id: string;
  type: IncidentType;
  severity: IncidentSeverity;
  /** What the incident is about, unique among unresolved incidents of one type (a station id, a session id, ...). */
  subject: string;
  stationId: string | null;
  state: IncidentState;
  summary: string;
  details: IncidentDetails;
  detectedAt: string;
  /** The last time a detector found the condition still true. */
  lastSeenAt: string;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  resolvedAt: string | null;
  /** `system` when a detector resolved it, else the operator name. */
  resolvedBy: string | null;
  resolution: string | null;
  /** Optimistic concurrency (rule L2). */
  rowVersion: number;
}

export class IncidentStateError extends Error {
  constructor(
    readonly code: 'resolved',
    message: string,
  ) {
    super(message);
    this.name = 'IncidentStateError';
  }
}

/** What changes when a transition is applied. `changed: false` means the request was already satisfied (idempotent). */
export interface TransitionResult {
  incident: StoredIncident;
  changed: boolean;
}

/** Open to Acknowledged. Acknowledging again changes nothing. A resolved incident cannot be acknowledged. */
export function acknowledge(i: StoredIncident, by: string, now: string): TransitionResult {
  if (i.state === 'Resolved') throw new IncidentStateError('resolved', 'The incident is resolved and cannot be acknowledged');
  if (i.state === 'Acknowledged') return { incident: i, changed: false };
  return { incident: { ...i, state: 'Acknowledged', acknowledgedAt: now, acknowledgedBy: by }, changed: true };
}

/** Open or Acknowledged to Resolved. Resolving again changes nothing (the first reason stands). */
export function resolve(i: StoredIncident, by: string, reason: string, now: string): TransitionResult {
  if (i.state === 'Resolved') return { incident: i, changed: false };
  return { incident: { ...i, state: 'Resolved', resolvedAt: now, resolvedBy: by, resolution: reason }, changed: true };
}

/** Actor and reason a detector uses when the condition stopped holding. */
export const SYSTEM_ACTOR = 'system';
export const CONDITION_CLEARED = 'condition cleared';

/** Cursor for newest-first paging: where the previous page ended. Opaque to clients. */
export function encodeIncidentCursor(c: { detectedAt: string; id: string }): string {
  return Buffer.from(JSON.stringify([c.detectedAt, c.id]), 'utf8').toString('base64url');
}

/** Null when the text is not a cursor this module made. */
export function decodeIncidentCursor(raw: string): { detectedAt: string; id: string } | null {
  try {
    const v: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!Array.isArray(v) || v.length !== 2 || typeof v[0] !== 'string' || typeof v[1] !== 'string') return null;
    if (Number.isNaN(Date.parse(v[0])) || !/^[0-9a-f-]{36}$/i.test(v[1])) return null;
    return { detectedAt: new Date(v[0]).toISOString(), id: v[1] };
  } catch {
    return null;
  }
}
