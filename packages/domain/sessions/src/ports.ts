/** Repository port for the session module (rule P1, ADR 0003). */
import type { AuthorizationStatus, CommandOutcomeKind, ConnectorView, OcppVersion } from '@csms/contracts';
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
import type { StoredTransactionEvent, StreamState, TransactionEventData } from './transaction-events.js';

/** A session that was just created, offered to the command module in the same transaction (ADR 0008). */
export interface SessionStartObserved {
  stationId: string;
  protocol: OcppVersion;
  sessionId: string;
  idTagHash: string | null;
  connectorId: number | null;
  evseId: number | null;
  /** 2.0.1 `transactionInfo.remoteStartId`. */
  remoteStartId: number | null;
  /** ISO 8601: Control clock when the session was recorded. */
  observedAt: string;
}
/**
 * Lets a session-changing transaction complete matching remote commands in the same transaction
 * (ADR 0008 D5). Implemented by the persistence layer on the transaction's own connection.
 */
export interface CommandObservations {
  observeSessionStarted(observation: SessionStartObserved, matchWindowMs: number, now: string): Promise<void>;
  observeSessionEnded(observation: { stationId: string; sessionId: string }, now: string): Promise<void>;
}
/** A session that just started, offered to the reservation module in the same transaction (ADR 0009 D13). */
export interface ReservationStartObserved {
  stationId: string;
  sessionId: string;
  /** The driver of the accepted tag in the start message. Null when there was no token, or it was not accepted. */
  driverId: string | null;
  /**
   * The connection whose earlier `Authorize` may identify the driver (OCPP 2.0.1 `Started` without an idToken). Null when
   * the start named a token, so evidence is never used to second-guess one.
   */
  evidenceConnectionId: string | null;
  /** The reservation id the station reported in the start message. */
  wireReservationId: number | null;
  /** ISO 8601: Control clock. */
  observedAt: string;
}
export type ReservationStartResult =
  | { outcome: 'consumed'; reservationId: string; evidence: 'wireReservationId' | 'inferred' }
  /** `anomaly`: the start named a reservation that could not be used, or the match was ambiguous. A normal start has none. */
  | { outcome: 'none'; reason: string; anomaly: boolean };
/**
 * Lets a session start consume the reservation it used in the same transaction (ADR 0009 D13, D14). Implemented by the
 * persistence layer on the transaction's own connection.
 */
export interface ReservationObservations {
  /**
   * `SELECT ... FOR UPDATE` on the station row. Must be the FIRST statement of any transaction that creates a session, so
   * the lock order is always station, reservation rows, transaction stream and session rows (ADR 0009 D14).
   */
  lockStationForSessionStart(stationId: string): Promise<void>;
  observeReservationStart(observation: ReservationStartObserved): Promise<ReservationStartResult>;
}
export interface SessionTx extends Pick<CommandObservations, 'observeSessionStarted'>, ReservationObservations {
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

export interface EvseConnectorStatusUpdate {
  stationId: string;
  evseId: number;
  connectorId: number;
  status: string;
  statusAt: string;
}

/**
 * One transaction for inbox + domain effect + outbox (architecture section 7). Includes the TransactionEvent
 * operations so a 2.0.1 Updated/Ended is stored and projected in the same transaction as its inbox row.
 */
export interface CommandOutcomeInput {
  commandId: string;
  attemptId: string;
  outcome: CommandOutcomeKind;
  responsePayload: Record<string, unknown> | null;
  respondedAt: string;
}
export interface CommandOutcomeApplied {
  /** False when the command or attempt is unknown. */
  found: boolean;
  /** False when this attempt already had an outcome (redelivery). */
  attemptUpdated: boolean;
}
export interface InboundTx extends TransactionEventTx {
  /** Records a gateway CALL outcome on the command in this transaction (ADR 0008). Scrubs the payload when terminal. */
  applyCommandOutcome(input: CommandOutcomeInput): Promise<CommandOutcomeApplied>;
  /** 2.0.1: creates the EVSE connector if needed; updates status only if strictly newer. Returns whether it applied. */
  applyEvseConnectorStatus(update: EvseConnectorStatusUpdate): Promise<boolean>;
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
  /** 2.0.1 ordering state (ADR 0007 T10); null for 1.6. */
  stream: Pick<StreamState, 'baseSeqNo' | 'nextSeqNo' | 'endedSeqNo'> | null;
  /** The reservation this session consumed (ADR 0009 D13), or null. */
  reservationId: string | null;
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
  /** 2.0.1: stored seqNos of a transaction in [fromSeqNo, toSeqNo). */
  listTransactionSeqNos(stationId: string, transactionId: string, fromSeqNo: number, toSeqNo: number): Promise<number[]>;
  /** null when the station does not exist. */
  listConnectors(stationId: string): Promise<ConnectorView[] | null>;
}

// ---------- OCPP 2.0.1 TransactionEvent (ADR 0007 T6 to T9) ----------

/** A 2.0.1 session as created by the projection of `Started`. */
export interface NewSession201 {
  stationId: string;
  /** Station-generated transaction id. */
  transactionId: string;
  evseId: number | null;
  connectorId: number | null;
  idTagHash: string | null;
  idTagHint: string | null;
  authorizationStatus: AuthorizationStatus | null;
  startedAt: string;
  meterStartWh: number | null;
  reservationId: number | null;
  chargingState: string | null;
  startConnectionId: string;
  startOcppMessageId: string;
  receivedAt: string;
}

export interface Session201 {
  id: string;
  transactionId: string;
  stationId: string;
  evseId: number | null;
  connectorId: number | null;
  authorizationStatus: AuthorizationStatus | null;
  startedAt: string;
  meterStartWh: number | null;
}

export interface NewTransactionEvent {
  stationId: string;
  transactionId: string;
  data: TransactionEventData;
  payloadHash: string;
  receivedAt: string;
}

/** One transaction (shared client) for storing and projecting TransactionEvents. */
export interface TransactionEventTx extends CommandObservations, ReservationObservations {
  /**
   * Create the stream row if absent, then lock it (`SELECT ... FOR UPDATE`). Serializes all events of one
   * station transaction across replicas until COMMIT.
   */
  lockStream(stationId: string, transactionId: string): Promise<StreamState>;
  /** Payload hash of the stored event at this seqNo, or null. */
  findEventHash(stationId: string, transactionId: string, seqNo: number): Promise<string | null>;
  insertEvent(e: NewTransactionEvent): Promise<void>;
  listUnappliedEvents(stationId: string, transactionId: string): Promise<StoredTransactionEvent[]>;
  markApplied(stationId: string, transactionId: string, seqNos: readonly number[]): Promise<void>;
  updateStream(stationId: string, transactionId: string, stream: StreamState): Promise<void>;
  createSession201(s: NewSession201): Promise<Session201>;
  getSession201(sessionId: string): Promise<Session201 | null>;
  setChargingState(sessionId: string, chargingState: string): Promise<void>;
  /** Inserts samples not stored yet (dedup on fingerprint). Returns the number inserted. */
  insertMeterSamples(sessionId: string, samples: readonly MeterSample[]): Promise<number>;
  /** Completes an Active session. Safe without a row version: the stream lock serializes the transaction. */
  completeSession201(sessionId: string, stop: StoredStop): Promise<boolean>;
  appendOutbox(event: OutboxEvent): Promise<void>;
}

export interface TransactionEventRepository {
  /** Resolves only after COMMIT. */
  withTransaction<T>(work: (tx: TransactionEventTx) => Promise<T>): Promise<T>;
}
