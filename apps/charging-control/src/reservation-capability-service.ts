import type { ReservationCapabilityReport, ReservationCapabilityResult, StationReservationStatusView } from '@csms/contracts';
import { calculateCapacity, slotsFrom16, slotsFrom201, type Slot } from '@csms/domain-reservations';
import { isOnline, type StationCapabilityRepository, type StationPolicy, type StationRepository } from '@csms/domain-stations';

/** Reservation capability and slot capacity of stations (ADR 0009 D3, D9, D10). */
export class ReservationCapabilityService {
  constructor(
    private readonly repo: StationCapabilityRepository,
    private readonly stations: Pick<StationRepository, 'getStation'>,
    private readonly policy: StationPolicy,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** What a gateway reported after probing a station. Null for an unknown station. */
  record(stationId: string, report: ReservationCapabilityReport): Promise<ReservationCapabilityResult | null> {
    return this.repo.recordReservationCapability(stationId, report);
  }

  /** Null for an unknown station. */
  async status(stationId: string): Promise<StationReservationStatusView | null> {
    const station = await this.stations.getStation(stationId);
    if (!station) return null;
    const [capability, facts] = await Promise.all([this.repo.getReservationCapability(stationId), this.repo.getCapacityFacts(stationId)]);
    if (!facts) return null;
    const slots: Slot[] =
      facts.protocolVersion === '1.6'
        ? slotsFrom16(facts.connectors)
        : facts.protocolVersion === '2.0.1'
          ? slotsFrom201(facts.evseConnectors)
          : [];
    // Reservations do not exist yet, so none is counted (ADR 0009 task 4 adds them). Until then `reserved` is truly zero.
    const capacity = calculateCapacity({ slots, occupiedSlotIds: facts.occupiedSlotIds, reservedCount: 0 });
    return {
      stationId,
      capability,
      capacity: {
        ...capacity,
        observedAt: facts.observedAt,
        // Slot status comes from what the station last reported. When it is not online now, say so.
        basis: isOnline(station.lastSeenAt, this.clock(), this.policy) ? 'live' : 'last_known',
      },
    };
  }
}
