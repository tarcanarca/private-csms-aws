/**
 * Operational summary (ADR 0010 D5): the counts behind the P0 gauges (offline stations, incomplete sessions, unconfirmed
 * reservations, a stuck outbox, open incidents). Control reads them; the Coordinator, as the single emitter, turns them into
 * gauges. Pure types and the repository port: no I/O (rule P1).
 */

export interface StationCounts {
  /** Accepted stations. */
  total: number;
  /** Seen within the online window (two heartbeat intervals, `isOnline`). */
  online: number;
  /** Seen before, but not within the online window. */
  offline: number;
  /** Accepted but never seen: registered, not yet connected. Not an outage, so not counted as offline. */
  neverConnected: number;
}

export interface OpenIncidentCount {
  type: string;
  severity: string;
  count: number;
}

export interface OperationsSummary {
  generatedAt: string;
  stations: StationCounts;
  sessions: {
    /** Sessions in state Active (1.6 and 2.0.1). */
    active: number;
    /** 2.0.1 sessions whose `Ended` is stored but not applied because an earlier seqNo is missing (ADR 0007 T10). */
    incomplete: number;
  };
  reservations: {
    /** The charger has not agreed with the CSMS yet: Active and Pending or Unknown, or Cancelled and CancelPending. */
    pendingUnsynced: number;
  };
  outbox: {
    /** `CommandRequested` rows nobody published yet. Session rows are never published (ADR 0008 D3) and are not counted. */
    unpublished: number;
    /** Age of the oldest unpublished row in seconds, or null when there is none. */
    oldestAgeSeconds: number | null;
  };
  /** Empty until incidents exist (Phase 6 task 6). */
  incidentsOpen: OpenIncidentCount[];
}

export interface SummaryQuery {
  /** The instant the summary is for (ISO). */
  now: string;
  /** A station last seen at or after this instant is online. */
  onlineSince: string;
}

export interface OperationsSummaryRepository {
  read(query: SummaryQuery): Promise<Omit<OperationsSummary, 'generatedAt'>>;
}
