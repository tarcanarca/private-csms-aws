/**
 * OCPP 2.0.1 TransactionEvent rules (ADR 0007 T6 to T10). Pure: no I/O, no protocol types, no clock.
 *
 * Every event is stored, keyed by (station, station transaction id, seqNo). The projection applies stored
 * events only along the contiguous seqNo prefix that starts at the `Started` event, so duplicates and
 * reordered deliveries converge on the same session.
 */
import type { AuthorizationStatus, MeterValue } from '@csms/contracts';
import { DEFAULT_MEASURAND, type OutboxEvent } from './index.js';
import type { Session201, StoredStop } from './ports.js';

export type TransactionEventType = 'Started' | 'Updated' | 'Ended';

/** Canonical, version-independent content of one TransactionEvent as stored. Never holds a raw idToken. */
export interface TransactionEventData {
  eventType: TransactionEventType;
  seqNo: number;
  /** Station clock (ISO 8601). */
  timestamp: string;
  triggerReason: string;
  evseId?: number;
  connectorId?: number;
  chargingState?: string;
  stoppedReason?: string;
  reservationId?: number;
  /** Canonical meter values (string `value`, unit multiplier already applied). */
  meterValue?: MeterValue[];
}

/** Per-transaction bookkeeping (`session.transaction_stream`). */
export interface StreamState {
  /** seqNo of the `Started` event; null until it arrived (ADR 0007 T7). */
  baseSeqNo: number | null;
  /** Next seqNo the projection will apply; null until `Started` arrived. */
  nextSeqNo: number | null;
  /** seqNo of the stored `Ended` event, applied or not. */
  endedSeqNo: number | null;
  /** The session, once `Started` was applied. */
  sessionId: string | null;
}

export const EMPTY_STREAM: StreamState = { baseSeqNo: null, nextSeqNo: null, endedSeqNo: null, sessionId: null };

export interface StoredTransactionEvent {
  seqNo: number;
  data: TransactionEventData;
  applied: boolean;
}

/** How a newly received event relates to what is stored (ADR 0007 T9). */
export type IncomingClassification = 'new' | 'duplicate' | 'conflict';

export function classifyIncoming(
  stream: StreamState,
  existingHashAtSeqNo: string | null,
  incoming: { eventType: TransactionEventType; seqNo: number; payloadHash: string },
): { kind: IncomingClassification; reason?: string } {
  if (existingHashAtSeqNo !== null) {
    return existingHashAtSeqNo === incoming.payloadHash
      ? { kind: 'duplicate' }
      : { kind: 'conflict', reason: `seqNo ${incoming.seqNo} was already received with a different payload` };
  }
  if (incoming.eventType === 'Ended' && stream.endedSeqNo !== null) {
    return { kind: 'conflict', reason: `Ended already received with seqNo ${stream.endedSeqNo}` };
  }
  if (incoming.eventType === 'Started' && stream.baseSeqNo !== null) {
    return { kind: 'conflict', reason: `Started already received with seqNo ${stream.baseSeqNo}` };
  }
  return { kind: 'new' };
}

/** Stream bookkeeping for a newly stored event, before projecting. */
export function recordIncoming(stream: StreamState, e: Pick<TransactionEventData, 'eventType' | 'seqNo'>): StreamState {
  if (e.eventType === 'Started') return { ...stream, baseSeqNo: e.seqNo, nextSeqNo: e.seqNo };
  if (e.eventType === 'Ended') return { ...stream, endedSeqNo: e.seqNo };
  return stream;
}

/**
 * Where a stored, not yet applied event sits relative to the stream:
 * - `waiting`: before `Started`, or after a gap; it is applied once the gap fills.
 * - `outside`: below the `Started` seqNo or above the `Ended` seqNo; stored as evidence, never applied.
 */
export function positionOf(stream: StreamState, seqNo: number): 'waiting' | 'outside' {
  if (stream.baseSeqNo !== null && seqNo < stream.baseSeqNo) return 'outside';
  if (stream.endedSeqNo !== null && seqNo > stream.endedSeqNo) return 'outside';
  return 'waiting';
}

export type ProjectionStep =
  | { kind: 'createSession'; seqNo: number; data: TransactionEventData; meterStartWh: number | null }
  | { kind: 'applyMeter'; seqNo: number; meterValue: MeterValue[] }
  | { kind: 'setChargingState'; seqNo: number; chargingState: string }
  | { kind: 'complete'; seqNo: number; stop: { stoppedAt: string; meterStopWh: number | null; reason: string | null } }
  | { kind: 'outbox'; seqNo: number; eventType: 'SessionStarted' | 'SessionEnded' }
  | { kind: 'markApplied'; seqNo: number };

/**
 * Apply stored events from `nextSeqNo` while they are contiguous (ADR 0007 T8). Stops at a gap and after
 * `Ended`. `events` may contain any stored events in any order; applied ones are skipped.
 */
export function planProjection(
  stream: StreamState,
  events: readonly StoredTransactionEvent[],
): { steps: ProjectionStep[]; next: StreamState } {
  const steps: ProjectionStep[] = [];
  if (stream.nextSeqNo === null) return { steps, next: stream };
  const bySeq = new Map(events.filter((e) => !e.applied).map((e) => [e.seqNo, e]));
  let next = stream.nextSeqNo;
  for (let e = bySeq.get(next); e; e = bySeq.get(next)) {
    if (stream.endedSeqNo !== null && next > stream.endedSeqNo) break;
    const d = e.data;
    if (next === stream.baseSeqNo && d.eventType === 'Started') {
      steps.push({ kind: 'createSession', seqNo: next, data: d, meterStartWh: meterStartFrom(d.meterValue ?? []) });
      steps.push({ kind: 'outbox', seqNo: next, eventType: 'SessionStarted' });
    }
    if (d.meterValue?.length) steps.push({ kind: 'applyMeter', seqNo: next, meterValue: d.meterValue });
    if (d.chargingState !== undefined) steps.push({ kind: 'setChargingState', seqNo: next, chargingState: d.chargingState });
    if (d.eventType === 'Ended') {
      steps.push({
        kind: 'complete',
        seqNo: next,
        stop: { stoppedAt: new Date(d.timestamp).toISOString(), meterStopWh: meterStopFrom(d.meterValue ?? []), reason: d.stoppedReason ?? null },
      });
      steps.push({ kind: 'outbox', seqNo: next, eventType: 'SessionEnded' });
    }
    steps.push({ kind: 'markApplied', seqNo: next });
    next++;
    if (d.eventType === 'Ended') break;
  }
  return { steps, next: { ...stream, nextSeqNo: next } };
}

/** True once the projection has applied the stored `Ended`. */
export function isEndApplied(stream: StreamState): boolean {
  return stream.endedSeqNo !== null && stream.nextSeqNo !== null && stream.nextSeqNo > stream.endedSeqNo;
}

/** ADR 0007 T10. Without a stored `Ended` the session is Active. */
export function completenessOf(stream: StreamState): 'Active' | 'Incomplete' | 'Complete' {
  if (stream.endedSeqNo === null) return 'Active';
  return isEndApplied(stream) ? 'Complete' : 'Incomplete';
}

/** seqNos between the applied prefix and the stored `Ended` that were never received (first `limit`). */
export function missingSeqNos(stream: StreamState, storedSeqNos: Iterable<number>, limit = 100): number[] {
  if (stream.endedSeqNo === null || stream.nextSeqNo === null || isEndApplied(stream)) return [];
  const stored = new Set(storedSeqNos);
  const out: number[] = [];
  for (let s = stream.nextSeqNo; s < stream.endedSeqNo && out.length < limit; s++) if (!stored.has(s)) out.push(s);
  return out;
}

/** Wh of one energy-register sample, or null when it is not an energy register reading in Wh or kWh. */
function registerWh(v: MeterValue['sampledValue'][number]): number | null {
  if ((v.measurand ?? DEFAULT_MEASURAND) !== DEFAULT_MEASURAND || v.phase !== undefined) return null;
  const unit = v.unit ?? 'Wh';
  if (unit !== 'Wh' && unit !== 'kWh') return null;
  const n = Number(v.value);
  if (!Number.isFinite(n)) return null;
  return Math.round(unit === 'kWh' ? n * 1000 : n);
}

function pickRegister(values: readonly MeterValue[], context: string, latest: boolean): number | null {
  let fallback: { at: number; wh: number } | null = null;
  for (const mv of values) {
    const at = Date.parse(mv.timestamp);
    for (const v of mv.sampledValue) {
      const wh = registerWh(v);
      if (wh === null) continue;
      if (v.context === context) return wh;
      if (!fallback || (latest ? at >= fallback.at : at < fallback.at)) fallback = { at, wh };
    }
  }
  return fallback?.wh ?? null;
}

/** Start reading: the `Transaction.Begin` energy register value, else the earliest register reading, else null. */
export function meterStartFrom(values: readonly MeterValue[]): number | null {
  const wh = pickRegister(values, 'Transaction.Begin', false);
  return wh !== null && wh >= 0 ? wh : null;
}

/** Stop reading: the `Transaction.End` energy register value, else the latest register reading, else null. */
export function meterStopFrom(values: readonly MeterValue[]): number | null {
  return pickRegister(values, 'Transaction.End', true);
}

/** What a 2.0.1 session start carries besides the event itself (resolved by Control before the projection). */
export interface StartAuthorization {
  idTagHash: string | null;
  idTagHint: string | null;
  authorizationStatus: AuthorizationStatus | null;
}

/** Outbox event for a new 2.0.1 session. No raw tag and no tag hash. */
export function sessionStarted201Event(s: Session201): OutboxEvent {
  return {
    aggregateType: 'ChargingSession',
    aggregateId: s.id,
    eventType: 'SessionStarted',
    payload: {
      sessionId: s.id,
      ocppVersion: '2.0.1',
      transactionId: s.transactionId,
      stationId: s.stationId,
      evseId: s.evseId,
      connectorId: s.connectorId,
      startedAt: s.startedAt,
      meterStartWh: s.meterStartWh,
      authorizationStatus: s.authorizationStatus,
    },
  };
}

export function sessionEnded201Event(s: Session201, stop: StoredStop): OutboxEvent {
  return {
    aggregateType: 'ChargingSession',
    aggregateId: s.id,
    eventType: 'SessionEnded',
    payload: {
      sessionId: s.id,
      ocppVersion: '2.0.1',
      transactionId: s.transactionId,
      stationId: s.stationId,
      evseId: s.evseId,
      connectorId: s.connectorId,
      stoppedAt: stop.stoppedAt,
      meterStopWh: stop.meterStopWh,
      energyWh: stop.meterStopWh !== null && s.meterStartWh !== null ? stop.meterStopWh - s.meterStartWh : null,
      reason: stop.reason,
    },
  };
}
