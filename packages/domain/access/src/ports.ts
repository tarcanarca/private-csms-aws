/** Repository port for the access module (rule P1, ADR 0003). */
import type { DriverView, IdTagView } from '@csms/contracts';
import type { TagForAuthorization } from './index.js';

export class NotFoundError extends Error {
  constructor(what: string) {
    super(`${what} not found`);
    this.name = 'NotFoundError';
  }
}

/** The row changed since the caller read it (L2). Re-read and retry. */
export class VersionConflictError extends Error {
  constructor(what: string) {
    super(`${what} was modified concurrently; re-read and retry`);
    this.name = 'VersionConflictError';
  }
}

export class TagAlreadyEnrolledError extends Error {
  constructor() {
    super('This tag is already enrolled');
    this.name = 'TagAlreadyEnrolledError';
  }
}

/** A successful OCPP 2.0.1 Authorize, remembered for a tokenless `TransactionEvent Started` on the same connection (ADR 0009 D7). */
export interface NewAuthorizationEvidence {
  stationId: string;
  connectionId: string;
  ocppMessageId: string;
  driverId: string;
  driverGroupToken: string;
  authorizedAt: string;
  expiresAt: string;
}

export interface StoredAuthorizationEvidence extends NewAuthorizationEvidence {
  id: string;
  consumedAt: string | null;
  consumedSessionId: string | null;
  /** Set when the connection closed. */
  invalidatedAt: string | null;
}

/** The raw tag is never part of the evidence. */
export interface AuthorizationEvidenceRepository {
  /**
   * Idempotent on (station, connection, OCPP message id): a resend returns the row stored first, unchanged, and
   * `created` is false. Resolves only after the row is committed.
   */
  record(evidence: NewAuthorizationEvidence): Promise<{ evidence: StoredAuthorizationEvidence; created: boolean }>;
  /** Rows of one connection that are not consumed, not invalidated and not yet expired at `now`, oldest first. */
  listOpen(stationId: string, connectionId: string, now: string): Promise<StoredAuthorizationEvidence[]>;
  /** Marks the row consumed by `sessionId`. False when it was already consumed, invalidated or expired. At most one caller wins. */
  consume(id: string, sessionId: string, now: string): Promise<boolean>;
  /** Closes every open row of the connection (it disconnected). Returns how many rows were closed. */
  invalidateForConnection(stationId: string, connectionId: string, now: string): Promise<number>;
}

export interface AccessRepository {
  createDriver(displayName: string): Promise<DriverView>;
  getDriver(id: string): Promise<DriverView | null>;
  listDrivers(limit: number, after?: string): Promise<DriverView[]>;
  /**
   * Optimistic update (L2): applies only when the stored row version equals `expectedVersion`.
   * Throws NotFoundError or VersionConflictError.
   */
  setDriverActive(id: string, active: boolean, expectedVersion: number): Promise<DriverView>;

  /** Throws NotFoundError for an unknown driver and TagAlreadyEnrolledError for a duplicate hash. */
  enrolTag(driverId: string, tagHash: string, hint: string): Promise<IdTagView>;
  listTags(driverId: string): Promise<IdTagView[]>;
  /** Optimistic update (L2). Throws NotFoundError or VersionConflictError. */
  setTagBlocked(id: string, blocked: boolean, expectedVersion: number): Promise<IdTagView>;

  findTagForAuthorization(tagHash: string): Promise<TagForAuthorization | null>;
}
