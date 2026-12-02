/**
 * Charging session rules. Pure: no I/O, no protocol types, no clock. Hashing is deterministic computation.
 */
import { createHash } from 'node:crypto';
import type {
  AuthorizationStatus,
  MeterValue,
  StartTransactionRequest,
  StopTransactionEvent,
} from '@csms/contracts';

export * from './ports.js';

export type SessionState = 'Active' | 'Completed';

/**
 * Natural key of a session start (ADR 0006). Everything the station itself sends, so a resend with a
 * new OCPP message id, on a new connection, or through another gateway replica maps to the same session.
 */
export interface SessionNaturalKey {
  stationId: string;
  connectorId: number;
  idTagHash: string;
  /** Station clock at start (ISO 8601). */
  startedAt: string;
  meterStartWh: number;
}

export interface NewSession extends SessionNaturalKey {
  idTagHint: string;
  /** StartTransaction always creates the session; a non-Accepted tag is flagged here. */
  authorizationStatus: AuthorizationStatus;
  reservationId: number | null;
  startConnectionId: string;
  startOcppMessageId: string;
  receivedAt: string;
}

export interface SessionRecord extends NewSession {
  id: string;
  transactionId: number;
  state: SessionState;
  rowVersion: number;
}

export interface OutboxEvent {
  aggregateType: 'ChargingSession';
  aggregateId: string;
  eventType: 'SessionStarted' | 'SessionEnded';
  payload: Record<string, unknown>;
}

/** Build the session to insert. The tag is already hashed and masked by the caller. */
export function planSessionStart(
  req: StartTransactionRequest,
  tag: { hash: string; hint: string; status: AuthorizationStatus },
): NewSession {
  return {
    stationId: req.stationId,
    connectorId: req.connectorId,
    idTagHash: tag.hash,
    idTagHint: tag.hint,
    startedAt: req.timestamp,
    meterStartWh: req.meterStartWh,
    authorizationStatus: tag.status,
    reservationId: req.reservationId ?? null,
    startConnectionId: req.connectionId,
    startOcppMessageId: req.ocppMessageId,
    receivedAt: req.receivedAt,
  };
}

/** Outbox event for a newly created session. Contains no raw tag and no tag hash. */
export function sessionStartedEvent(s: SessionRecord): OutboxEvent {
  return {
    aggregateType: 'ChargingSession',
    aggregateId: s.id,
    eventType: 'SessionStarted',
    payload: {
      sessionId: s.id,
      transactionId: s.transactionId,
      stationId: s.stationId,
      connectorId: s.connectorId,
      startedAt: s.startedAt,
      meterStartWh: s.meterStartWh,
      authorizationStatus: s.authorizationStatus,
    },
  };
}

/** Stored stop data of a session (null while Active). */
export interface SessionStop {
  stoppedAt: string;
  meterStopWh: number;
  reason: string | null;
}

export type StopDecision = 'apply' | 'duplicate' | 'conflict';

/**
 * A StopTransaction for an Active session is applied. For a Completed session the same stop
 * (same meter value and instant) is a duplicate; anything else is a conflict to quarantine.
 */
export function decideStop(
  session: { state: SessionState; stop: SessionStop | null },
  stop: Pick<StopTransactionEvent, 'meterStopWh' | 'timestamp'>,
): StopDecision {
  if (session.state === 'Active') return 'apply';
  const s = session.stop;
  if (s && s.meterStopWh === stop.meterStopWh && Date.parse(s.stoppedAt) === Date.parse(stop.timestamp)) {
    return 'duplicate';
  }
  return 'conflict';
}

export function sessionEndedEvent(s: { id: string; transactionId: number; stationId: string; connectorId: number; meterStartWh: number }, stop: SessionStop): OutboxEvent {
  return {
    aggregateType: 'ChargingSession',
    aggregateId: s.id,
    eventType: 'SessionEnded',
    payload: {
      sessionId: s.id,
      transactionId: s.transactionId,
      stationId: s.stationId,
      connectorId: s.connectorId,
      stoppedAt: stop.stoppedAt,
      meterStopWh: stop.meterStopWh,
      energyWh: stop.meterStopWh - s.meterStartWh,
      reason: stop.reason,
    },
  };
}

export interface MeterSample {
  sampledAt: string;
  measurand: string;
  phase: string | null;
  location: string | null;
  unit: string | null;
  context: string | null;
  format: string | null;
  value: string;
  valueNumeric: number | null;
  fingerprint: string;
}

/** OCPP 1.6 default measurand when none is given. */
export const DEFAULT_MEASURAND = 'Energy.Active.Import.Register';

/**
 * Flatten meter values into samples with a fingerprint of the normalized reading.
 * The instant is normalized, so the same reading sent with a different time-zone offset dedups too.
 */
export function toMeterSamples(values: readonly MeterValue[]): MeterSample[] {
  const out: MeterSample[] = [];
  for (const mv of values) {
    const sampledAt = new Date(mv.timestamp).toISOString();
    for (const sv of mv.sampledValue) {
      const sample = {
        sampledAt,
        measurand: sv.measurand ?? DEFAULT_MEASURAND,
        phase: sv.phase ?? null,
        location: sv.location ?? null,
        unit: sv.unit ?? null,
        context: sv.context ?? null,
        format: sv.format ?? null,
        value: sv.value,
      };
      const n = Number(sv.value);
      out.push({
        ...sample,
        valueNumeric: sv.value.trim() !== '' && Number.isFinite(n) ? n : null,
        fingerprint: createHash('sha256').update(JSON.stringify(Object.values(sample))).digest('hex'),
      });
    }
  }
  return out;
}

/** Status ordering for StatusNotification: apply only when strictly newer than what is stored. */
export function isNewerStatus(storedAt: string | null, incomingAt: string): boolean {
  return storedAt === null || Date.parse(incomingAt) > Date.parse(storedAt);
}

/** Deterministic JSON (sorted keys) for payload hashing. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function payloadHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export type Completeness = 'Active' | 'Complete';

/**
 * Energy in Wh. Completed: meterStop - meterStart. Active: the latest energy register reading
 * (Wh or kWh) minus meterStart, or null when there is none.
 */
export function sessionEnergyWh(
  s: { meterStartWh: number; stop: SessionStop | null },
  samples: readonly Pick<MeterSample, 'measurand' | 'unit' | 'valueNumeric' | 'sampledAt' | 'phase'>[],
): number | null {
  if (s.stop) return s.stop.meterStopWh - s.meterStartWh;
  let latest: { at: number; wh: number } | null = null;
  for (const m of samples) {
    if (m.measurand !== DEFAULT_MEASURAND || m.valueNumeric === null || m.phase !== null) continue;
    const unit = m.unit ?? 'Wh';
    if (unit !== 'Wh' && unit !== 'kWh') continue;
    const wh = unit === 'kWh' ? m.valueNumeric * 1000 : m.valueNumeric;
    const at = Date.parse(m.sampledAt);
    if (!latest || at >= latest.at) latest = { at, wh };
  }
  return latest ? Math.round(latest.wh - s.meterStartWh) : null;
}
