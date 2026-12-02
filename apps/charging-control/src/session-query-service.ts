import type { ConnectorView, SessionDetailView, SessionView } from '@csms/contracts';
import {
  sessionEnergyWh,
  type SessionListFilter,
  type SessionReadRepository,
  type StoredSession,
} from '@csms/domain-sessions';

/** Read-only operator views of sessions and connectors. */
export class SessionQueryService {
  constructor(private readonly repo: SessionReadRepository) {}

  async list(filter: SessionListFilter): Promise<SessionView[]> {
    return (await this.repo.listSessions(filter)).map((s) => view(s, s.stop ? sessionEnergyWh(s, []) : null));
  }

  async get(id: string): Promise<SessionDetailView | null> {
    const s = await this.repo.getSession(id);
    if (!s) return null;
    const samples = await this.repo.listMeterSamples(s.id);
    return {
      ...view(s, sessionEnergyWh(s, samples)),
      meterReadings: samples.map((m) => ({
        sampledAt: m.sampledAt,
        measurand: m.measurand,
        phase: m.phase,
        location: m.location,
        unit: m.unit,
        context: m.context,
        value: m.value,
      })),
    };
  }

  connectors(stationId: string): Promise<ConnectorView[] | null> {
    return this.repo.listConnectors(stationId);
  }
}

function view(s: StoredSession, energyWh: number | null): SessionView {
  return {
    id: s.id,
    transactionId: s.transactionId,
    stationId: s.stationId,
    connectorId: s.connectorId,
    idTagHint: s.idTagHint,
    authorizationStatus: s.authorizationStatus,
    state: s.state,
    completeness: s.state === 'Completed' ? 'Complete' : 'Active',
    startedAt: s.startedAt,
    stoppedAt: s.stop?.stoppedAt ?? null,
    meterStartWh: s.meterStartWh,
    meterStopWh: s.stop?.meterStopWh ?? null,
    energyWh,
    stopReason: s.stop?.reason ?? null,
  };
}
