import type {
  AuthorizeDecision,
  AuthorizeRequest,
  DriverView,
  IdTagView,
} from '@csms/contracts';
import { decideAuthorization, maskIdTag, type AccessRepository, type IdTagHasher } from '@csms/domain-access';

/** Drivers, tags and authorization. Raw tags are hashed on entry and never stored, logged or returned. */
export class AccessService {
  constructor(
    private readonly repo: AccessRepository,
    private readonly hasher: IdTagHasher,
  ) {}

  /** Hash, mask and decide a tag in one step (used by StartTransaction). */
  async resolveTag(idTag: string): Promise<{ hash: string; hint: string; status: AuthorizeDecision['status'] }> {
    const hash = this.hasher.hash(idTag);
    const tag = await this.repo.findTagForAuthorization(hash);
    return { hash, hint: maskIdTag(idTag), status: decideAuthorization(tag) };
  }

  /** Read-only: Authorize has no side effects, so a retried request needs no idempotency record. */
  async authorize(req: Pick<AuthorizeRequest, 'idTag'>): Promise<AuthorizeDecision> {
    const tag = await this.repo.findTagForAuthorization(this.hasher.hash(req.idTag));
    return { status: decideAuthorization(tag) };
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
