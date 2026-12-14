import type { OperationsSummaryView } from '@csms/contracts';
import type { OperationsSummaryRepository } from '@csms/domain-incidents';
import type { StationPolicy } from '@csms/domain-stations';

/**
 * Operational summary for the Coordinator's gauges (ADR 0010 D5). Online is the same rule as `isOnline`: seen within two
 * heartbeat intervals, so the gauge and the station API agree about which stations are offline.
 */
export class OperationsService {
  constructor(
    private readonly repo: OperationsSummaryRepository,
    private readonly policy: Pick<StationPolicy, 'heartbeatIntervalSeconds'>,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async summary(): Promise<OperationsSummaryView> {
    const now = this.clock();
    const onlineSince = new Date(now.getTime() - 2 * this.policy.heartbeatIntervalSeconds * 1000);
    const counts = await this.repo.read({ now: now.toISOString(), onlineSince: onlineSince.toISOString() });
    return { generatedAt: now.toISOString(), ...counts };
  }
}
