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
