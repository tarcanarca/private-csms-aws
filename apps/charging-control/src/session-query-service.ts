import type { ConnectorView, SessionDetailView, SessionListView, SessionView } from '@csms/contracts';
import {
  encodeSessionCursor,
  missingSeqNos,
  sessionCompleteness,
  sessionEnergyWh,
  type SessionListFilter,
  type SessionReadRepository,
  type StoredSession,
} from '@csms/domain-sessions';

/** Read-only operator views of sessions and connectors. */
export class SessionQueryService {
  constructor(private readonly repo: SessionReadRepository) {}

  async list(filter: SessionListFilter): Promise<SessionListView> {
    const rows = await this.repo.listSessions(filter);
    const last = rows.at(-1);
    return {
      items: rows.map((s) => view(s, s.stop ? sessionEnergyWh(s, []) : null)),
      nextBefore: last && rows.length === filter.limit ? encodeSessionCursor({ startedAt: last.startedAt, id: last.id }) : null,
    };
  }

  async get(id: string): Promise<SessionDetailView | null> {
    const s = await this.repo.getSession(id);
    if (!s) return null;
    const samples = await this.repo.listMeterSamples(s.id);
    const missing = await this.missing(s);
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
      missingSeqNos: missing,
    };
  }

  /** 2.0.1: seqNos never received between the applied prefix and a stored Ended (ADR 0007 T10). */
  private async missing(s: StoredSession): Promise<number[]> {
    const st = s.stream;
    if (!st || st.endedSeqNo === null || st.nextSeqNo === null || st.nextSeqNo > st.endedSeqNo) return [];
    const stored = await this.repo.listTransactionSeqNos(s.stationId, s.transactionId, st.nextSeqNo, st.endedSeqNo);
    return missingSeqNos({ ...st, sessionId: s.id }, stored);
  }

  connectors(stationId: string): Promise<ConnectorView[] | null> {
    return this.repo.listConnectors(stationId);
  }
}

function view(s: StoredSession, energyWh: number | null): SessionView {
  return {
    id: s.id,
    ocppVersion: s.ocppVersion,
    transactionId: s.transactionId,
    stationId: s.stationId,
    evseId: s.evseId,
    connectorId: s.connectorId,
    idTagHint: s.idTagHint,
    authorizationStatus: s.authorizationStatus,
    state: s.state,
    completeness: sessionCompleteness(s),
    startedAt: s.startedAt,
    stoppedAt: s.stop?.stoppedAt ?? null,
    meterStartWh: s.meterStartWh,
    meterStopWh: s.stop?.meterStopWh ?? null,
    energyWh,
    stopReason: s.stop?.reason ?? null,
    reservationId: s.reservationId,
  };
}
