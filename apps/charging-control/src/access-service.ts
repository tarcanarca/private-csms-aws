import type {
  AuthorizeDecision,
  AuthorizeRequest,
  DriverView,
  IdTagView,
} from '@csms/contracts';
import {
  decideAuthorization,
  maskIdTag,
  usesTagTable,
  type AccessRepository,
  type AuthorizationEvidenceRepository,
  type IdTagHasher,
} from '@csms/domain-access';
import { DEFAULT_RESERVATION_TIMINGS, isConsumable, type ReservationRepository } from '@csms/domain-reservations';

export interface AccessServiceOptions {
  /** Without it, Authorize stays a pure read and remembers nothing. */
  evidence?: AuthorizationEvidenceRepository;
  /** How long a successful Authorize stays usable as evidence (ADR 0009 D7). */
  evidenceWindowMs?: number;
  /** Without it no decision carries a driver group token (ADR 0009 D6). */
  reservations?: ReservationRepository;
  clock?: () => Date;
}

/** Whose tag it is. Only for a tag that is enrolled; the group token is pseudonymous, so keep it out of logs. */
export interface TagDriver {
  id: string;
  groupToken: string;
}

/** Drivers, tags and authorization. Raw tags are hashed on entry and never stored, logged or returned. */
export class AccessService {
  private readonly evidence: AuthorizationEvidenceRepository | undefined;
  private readonly reservations: ReservationRepository | undefined;
  private readonly evidenceWindowMs: number;
  private readonly clock: () => Date;

  constructor(
    private readonly repo: AccessRepository,
    private readonly hasher: IdTagHasher,
    opts: AccessServiceOptions = {},
  ) {
    this.evidence = opts.evidence;
    this.reservations = opts.reservations;
    this.evidenceWindowMs = opts.evidenceWindowMs ?? DEFAULT_RESERVATION_TIMINGS.authorizationCorrelationMs;
    this.clock = opts.clock ?? (() => new Date());
  }

  /**
   * Hash, mask and decide a tag in one step (used by StartTransaction and TransactionEvent Started).
   * A 2.0.1 token type outside the tag table is Invalid without a lookup (ADR 0007 R4).
   */
  async resolveTag(
    idTag: string,
    idTokenType?: string,
  ): Promise<{ hash: string; hint: string; status: AuthorizeDecision['status']; driver: TagDriver | null }> {
    const hash = this.hasher.hash(idTag);
    if (!usesTagTable(idTokenType)) return { hash, hint: maskIdTag(idTag), status: 'Invalid', driver: null };
    const tag = await this.repo.findTagForAuthorization(hash);
    const driver = tag ? { id: tag.driverId, groupToken: tag.driverGroupToken } : null;
    return { hash, hint: maskIdTag(idTag), status: decideAuthorization(tag), driver };
  }

  /**
   * The answer to an Authorize call. The decision itself is a read. For OCPP 2.0.1 an accepted decision is also remembered
   * (ADR 0009 D7) before the answer, so that a `TransactionEvent Started` without an idToken on this connection can be
   * tied to the driver. 1.6 needs none: `StartTransaction` always carries the idTag. A resend of the same message returns
   * the same decision and stores nothing new. If storing fails, so does the call: the station is never told "Accepted"
   * for an authorization the CSMS did not record.
   */
  async authorize(req: AuthorizeRequest): Promise<AuthorizeDecision> {
    if (!usesTagTable(req.idTokenType)) return { status: 'Invalid' };
    const tag = await this.repo.findTagForAuthorization(this.hasher.hash(req.idTag));
    const status = decideAuthorization(tag);
    if (status === 'Accepted' && tag !== null && req.ocppVersion === '2.0.1' && this.evidence) {
      const now = this.clock();
      await this.evidence.record({
        stationId: req.stationId,
        connectionId: req.connectionId,
        ocppMessageId: req.ocppMessageId,
        driverId: tag.driverId,
        driverGroupToken: tag.driverGroupToken,
        authorizedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + this.evidenceWindowMs).toISOString(),
      });
    }
    // The group token tells the charger which reservation this tag belongs to (ADR 0009 D6). Never for a refused tag.
    const driverGroupToken = status === 'Accepted' && tag !== null
      ? await this.groupTokenFor(req.stationId, { id: tag.driverId, groupToken: tag.driverGroupToken })
      : undefined;
    return { status, ...(driverGroupToken !== undefined && { driverGroupToken }) };
  }

  /**
   * The driver's group token when the driver has a reservation at this station that a session can still use (ADR 0009 D6),
   * otherwise undefined. A tag without a reservation is authorized exactly as before and gets no token.
   */
  async groupTokenFor(stationId: string, driver: TagDriver): Promise<string | undefined> {
    if (!this.reservations) return undefined;
    const open = await this.reservations.withTransaction((tx) => tx.listOpenForDriver(driver.id));
    const now = this.clock();
    return open.some((r) => r.stationId === stationId && isConsumable(r.state, now, new Date(r.expiresAt))) ? driver.groupToken : undefined;
  }

  /** The connection closed: its authorizations can no longer be used as evidence. */
  invalidateEvidence(stationId: string, connectionId: string): Promise<number> {
    return this.evidence ? this.evidence.invalidateForConnection(stationId, connectionId, this.clock().toISOString()) : Promise.resolve(0);
  }

  createDriver(displayName: string): Promise<DriverView> {
    return this.repo.createDriver(displayName);
  }
  getDriver(id: string): Promise<DriverView | null> {
    return this.repo.getDriver(id);
  }
  listDrivers(limit: number, after?: string): Promise<DriverView[]> {
    return this.repo.listDrivers(limit, after);
  }
  deactivateDriver(id: string, rowVersion: number): Promise<DriverView> {
    return this.repo.setDriverActive(id, false, rowVersion);
  }
  enrolTag(driverId: string, idTag: string): Promise<IdTagView> {
    return this.repo.enrolTag(driverId, this.hasher.hash(idTag), maskIdTag(idTag));
  }
  listTags(driverId: string): Promise<IdTagView[]> {
    return this.repo.listTags(driverId);
  }
  setTagBlocked(id: string, blocked: boolean, rowVersion: number): Promise<IdTagView> {
    return this.repo.setTagBlocked(id, blocked, rowVersion);
  }
}
