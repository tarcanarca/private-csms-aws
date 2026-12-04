/** Repository port for the session module (rule P1, ADR 0003). */
import type { ConnectorView, OcppVersion } from '@csms/contracts';
import type {
  MeterSample,
  NewSession,
  OutboxEvent,
  SessionNaturalKey,
  SessionCursor,
  SessionRecord,
  SessionState,
  SessionStop,
} from './index.js';

export interface SessionTx {
  /** Record that the connector exists (idempotent). */
  ensureConnector(stationId: string, connectorId: number): Promise<void>;
  /**
   * Insert unless a session with the same natural key exists (`ON CONFLICT DO NOTHING`).
   * Returns the new session, or null when the key already existed.
   */
  insertSessionIfAbsent(session: NewSession): Promise<SessionRecord | null>;
  findByNaturalKey(key: SessionNaturalKey): Promise<SessionRecord | null>;
  /** Written in the same transaction as the domain change (transactional outbox). */
  appendOutbox(event: OutboxEvent): Promise<void>;
}

export interface SessionRepository {
  /** Resolves only after COMMIT. */
  withTransaction<T>(work: (tx: SessionTx) => Promise<T>): Promise<T>;
}

export type InboxClaim =
  | { claimed: true }
  | { claimed: false; payloadHash: string; outcome: string | null };

export interface ActiveOrCompletedSession {
  id: string;
  transactionId: number;
  stationId: string;
  connectorId: number;
  meterStartWh: number;
  state: SessionState;
  rowVersion: number;
  stop: SessionStop | null;
}

export interface ConnectorStatusUpdate {
  stationId: string;
  connectorId: number;
  status: string;
  errorCode: string;
  info: string | null;
  vendorId: string | null;
  vendorErrorCode: string | null;
  statusAt: string;
}

/** One transaction for inbox + domain effect + outbox (architecture section 7). */
export interface InboundTx {
  /**
   * Insert the inbox row. A concurrent duplicate waits on the primary key until the first commits,
   * then sees `claimed: false` with the stored hash and outcome.
   */
  claimInbox(key: string, eventType: string, payloadHash: string): Promise<InboxClaim>;
  setInboxOutcome(key: string, outcome: string): Promise<void>;
  /** Creates the connector if needed; updates status only if strictly newer. Returns whether it applied. */
  applyConnectorStatus(update: ConnectorStatusUpdate): Promise<boolean>;
  findSession(stationId: string, transactionId: number): Promise<ActiveOrCompletedSession | null>;
  /** Inserts samples not stored yet (dedup on fingerprint). Returns the number inserted. */
  insertMeterSamples(sessionId: string, samples: readonly MeterSample[]): Promise<number>;
  /** Optimistic (L2): applies only if still Active at `expectedVersion`. */
  completeSession(id: string, expectedVersion: number, stop: SessionStop): Promise<boolean>;
  appendOutbox(event: OutboxEvent): Promise<void>;
}

export interface InboundEventRepository {
  withTransaction<T>(work: (tx: InboundTx) => Promise<T>): Promise<T>;
}

/** The event references a transaction Control does not know (yet). Retryable: the Start may still be in flight. */
export class UnknownTransactionError extends Error {
  constructor(transactionId: number) {
    super(`Unknown transaction ${transactionId}`);
    this.name = 'UnknownTransactionError';
  }
}

/** The event contradicts what is stored. Not retryable: it is quarantined in the DLQ (ADR 0006 F2). */
export class ConflictingEventError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConflictingEventError';
  }
}

/** End of a session as read for the operator API. A 2.0.1 `Ended` may carry no energy reading. */
export interface StoredStop {
  stoppedAt: string;
  meterStopWh: number | null;
  reason: string | null;
}

/** Stored session as read for the operator API (no tag hash), for both protocol versions (ADR 0007 R1). */
export interface StoredSession {
  id: string;
  ocppVersion: OcppVersion;
  /** 1.6 integer as a string, or the 2.0.1 station transaction id. */
  transactionId: string;
  stationId: string;
  evseId: number | null;
  connectorId: number | null;
  idTagHint: string | null;
  authorizationStatus: 'Accepted' | 'Invalid' | null;
  state: SessionState;
  startedAt: string;
  meterStartWh: number | null;
  stop: StoredStop | null;
}

export interface SessionListFilter {
  limit: number;
  /** Keyset cursor: return sessions after this position in (startedAt DESC, id ASC) order. */
  before?: SessionCursor;
  stationId?: string;
  state?: SessionState;
}

export interface SessionReadRepository {
  listSessions(filter: SessionListFilter): Promise<StoredSession[]>;
  getSession(id: string): Promise<StoredSession | null>;
  listMeterSamples(sessionId: string): Promise<MeterSample[]>;
  /** null when the station does not exist. */
  listConnectors(stationId: string): Promise<ConnectorView[] | null>;
}
