/** Repository port for the command module (rule P1, ADR 0003, ADR 0008). */
import type { ClaimedReservation, CommandAttemptOutcome, CommandOutcomeKind, CommandState, CommandType, OcppVersion } from '@csms/contracts';

export interface StoredCommand {
  id: string;
  requestIdempotencyKey: string;
  stationId: string;
  commandType: CommandType;
  connectorId: number | null;
  evseId: number | null;
  /** RemoteStop target session, or null. */
  sessionId: string | null;
  /** 2.0.1 RequestStartTransaction remoteStartId. */
  remoteStartId: number | null;
  /** HMAC of the idTag (RemoteStart only). The raw tag lives only in the dispatch payload. */
  idTagHash: string | null;
  /** Masked tag for operator views. Not secret and not scrubbed. */
  idTagHint: string | null;
  state: CommandState;
  expiresAt: string;
  dispatchedAt: string | null;
  /** Session that satisfied a RemoteStart. */
  matchedSessionId: string | null;
  /** The reservation a ReserveNow or CancelReservation belongs to (ADR 0009). Null for remote start and stop. */
  reservationId: string | null;
  /** Optimistic lock (L2). */
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface StoredAttempt {
  id: string;
  commandId: string;
  connectionId: string;
  connectionEpoch: number;
  gatewayInstanceId: string;
  ocppMessageId: string;
  claimedAt: string;
  /** Set when the CALL frame was written to the socket. At most one attempt per command has it. */
  sentAt: string | null;
  outcome: CommandAttemptOutcome | null;
  responsePayload: Record<string, unknown> | null;
  respondedAt: string | null;
}

export interface NewCommand {
  requestIdempotencyKey: string;
  stationId: string;
  commandType: CommandType;
  connectorId: number | null;
  evseId: number | null;
  sessionId: string | null;
  remoteStartId: number | null;
  idTagHash: string | null;
  idTagHint: string | null;
  /** Kept until the command is claimed (the claim returns it once and scrubs it) or terminal. Never logged or published. */
  dispatchPayload: Record<string, unknown>;
  expiresAt: string;
  /** ReserveNow and CancelReservation only. Optional so remote start and stop callers stay as they are. */
  reservationId?: string | null;
}

export interface ClaimInput {
  connectionId: string;
  connectionEpoch: number;
  gatewayInstanceId: string;
  ocppMessageId: string;
}

export type ClaimResult =
  | { kind: 'claimed'; command: StoredCommand; attemptId: string; dispatchPayload: Record<string, unknown>; reservation: ClaimedReservation | null }
  | { kind: 'fenced' }
  | { kind: 'not_claimable' }
  /**
   * A `ReserveNow` is not sent until a capability probe succeeded on this connection (ADR 0009 D10). The command stays Queued;
   * the gateway asks again after the probe, and a reconnect lists it again.
   */
  | { kind: 'capability_pending' };

export interface OutcomeInput {
  commandId: string;
  attemptId: string;
  outcome: CommandOutcomeKind;
  responsePayload: Record<string, unknown> | null;
  respondedAt: string;
}

export interface OutcomeResult {
  /** Null when the command or attempt does not exist. */
  command: StoredCommand | null;
  /** Previous state; equal to `command.state` when only evidence was recorded. */
  previousState: CommandState | null;
  stateChanged: boolean;
  /** False when this attempt already had an outcome (duplicate delivery). */
  attemptUpdated: boolean;
}

export interface SweepContext {
  /** Clock of the caller (ISO 8601). */
  now: string;
  staleDispatchThresholdMs: number;
  matchWindowMs: number;
}

export interface SweepCounts {
  expired: number;
  indeterminate: number;
  failed: number;
}

export interface StartObservation {
  stationId: string;
  protocol: OcppVersion;
  sessionId: string;
  idTagHash: string | null;
  connectorId: number | null;
  evseId: number | null;
  remoteStartId: number | null;
  observedAt: string;
}

export interface StopObservation {
  stationId: string;
  endedSessionId: string;
}

export interface CommandTx {
  /** Idempotent on `requestIdempotencyKey`: `created` is false when the key already existed. */
  insertCommand(command: NewCommand, now: string): Promise<{ command: StoredCommand; created: boolean }>;
  findById(id: string): Promise<StoredCommand | null>;
  findByIdempotencyKey(key: string): Promise<StoredCommand | null>;
  /**
   * Takes a transaction-scoped lock (`pg_advisory_xact_lock` on hash(station, idTagHash)) and returns the oldest
   * non-terminal RemoteStart (Queued, Dispatched, Acknowledged, Indeterminate) for the station and tag, or null.
   * A Queued command whose TTL has passed (not yet swept) does not count.
   * Call it before `insertCommand` in the same transaction: concurrent creates for the same tag serialize on the lock.
   */
  lockAndFindLiveRemoteStart(stationId: string, idTagHash: string, now: string): Promise<StoredCommand | null>;
  /** Operator list, newest first, at most `limit` rows. */
  list(filter: { stationId?: string; state?: CommandState }, limit: number): Promise<StoredCommand[]>;
  /** Queued and not expired, creation order. */
  listQueuedForStation(stationId: string, now: string): Promise<StoredCommand[]>;
  attemptsOf(commandId: string): Promise<StoredAttempt[]>;
  /**
   * Fenced claim: checks the station epoch and connection under a shared row lock, moves Queued to
   * Dispatched when not expired, inserts the attempt. Returns the dispatch payload once and scrubs it in the same transaction.
   */
  claim(commandId: string, input: ClaimInput, now: string): Promise<ClaimResult>;
  /** Records the outcome on the attempt and applies `applyOutcome` to the command. */
  applyOutcome(input: OutcomeInput): Promise<OutcomeResult>;
  /** Optimistic state change; false when `expectedRowVersion` no longer matches. */
  setState(commandId: string, to: CommandState, expectedRowVersion: number, now: string): Promise<boolean>;
  /** Sets `sent_at` once; false when this or another attempt of the command is already sent. */
  markSent(attemptId: string, sentAt: string): Promise<boolean>;
  expireQueued(ctx: SweepContext): Promise<number>;
  markStaleDispatched(ctx: SweepContext): Promise<number>;
  /** Acknowledged or Indeterminate whose match window elapsed -> Failed (terminal, payload scrubbed). */
  failUnmatchedAfterWindow(ctx: SweepContext): Promise<number>;
  /** Completes matching RemoteStart commands in the observation's transaction. Returns completed command ids. */
  matchStartObservation(observation: StartObservation, matchWindowMs: number, now: string): Promise<string[]>;
  /** Completes RemoteStop commands targeting the ended session. Returns completed command ids. */
  matchStopObservation(observation: StopObservation, now: string): Promise<string[]>;
  /** Removes the raw idTag from the dispatch payload of terminal commands. True when a row was scrubbed. */
  scrubPayload(commandId: string): Promise<boolean>;
}

export interface CommandRepository {
  /** Resolves only after COMMIT. */
  withTransaction<T>(work: (tx: CommandTx) => Promise<T>): Promise<T>;
}
