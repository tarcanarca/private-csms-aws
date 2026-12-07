import type {
  BootDecision,
  BootRequest,
  ConnectivityEvent,
  ConnectivityResult,
  CreateStationRequest,
  StationView,
} from '@csms/contracts';
import {
  decideBoot,
  isOnline,
  type StationPolicy,
  type StationRecord,
  type StationRepository,
} from '@csms/domain-stations';
import { dummyHash, generateStationPassword, hashPassword, verifyPassword } from './password.js';

export class StationService {
  constructor(
    private readonly repo: StationRepository,
    private readonly policy: StationPolicy,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** Constant-work credential check; unknown stations still pay one hash verification. */
  async authenticate(stationId: string, password: string): Promise<boolean> {
    const stored = await this.repo.getCredentialHash(stationId);
    const ok = await verifyPassword(password, stored ?? (await dummyHash()));
    return stored !== null && ok;
  }

  /**
   * Durability boundary: the returned decision exists only after COMMIT.
   * Idempotent on (station, connectionId, ocppMessageId): a retry returns the stored decision.
   */
  async boot(req: BootRequest): Promise<BootDecision> {
    return this.repo.withTransaction(async (tx) => {
      const station = await tx.lockStation(req.stationId);
      if (station === null) {
        return decideBoot(null, this.policy, this.clock()); // nothing persisted for unknown stations
      }
      const prior = await tx.findBootDecision(req.stationId, req.connectionId, req.ocppMessageId);
      if (prior !== null) return prior;
      const decision = decideBoot(station, this.policy, this.clock());
      await tx.recordBoot(req, decision);
      return decision;
    });
  }

  /** Best-effort bookkeeping reported by gateways. Returns null for an unknown station. */
  recordConnectivity(stationId: string, event: ConnectivityEvent): Promise<ConnectivityResult | null> {
    return this.repo.recordConnectivity(stationId, event);
  }

  async createStation(
    req: CreateStationRequest,
  ): Promise<{ station: StationView; password: string }> {
    const password = generateStationPassword();
    const record = await this.repo.insertStation(
      req.stationId,
      req.registrationStatus,
      await hashPassword(password),
    );
    return { station: this.toView(record), password };
  }

  async getStation(stationId: string): Promise<StationView | null> {
    const record = await this.repo.getStation(stationId);
    return record ? this.toView(record) : null;
  }

  async list(limit: number, after?: string): Promise<StationView[]> {
    return (await this.repo.listStations(limit, after)).map((r) => this.toView(r));
  }

  private toView(r: StationRecord): StationView {
    return { ...r, online: isOnline(r.lastSeenAt, this.clock(), this.policy) };
  }
}
