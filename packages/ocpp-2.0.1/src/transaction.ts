/** Protocol adapter: OCPP 2.0.1 TransactionEvent and meter values <-> canonical contracts (ADR 0007 T8, T11). */
import type {
  IdTokenType,
  MeterValue,
  SampledValue,
  TransactionEventStartedDecision,
  TransactionEventStartedRequest,
} from '@csms/contracts';
import { groupIdTokenOf, type IdTokenInfo201 } from './authorize.js';

export interface SampledValue201 {
  value: number;
  context?: string;
  measurand?: string;
  phase?: string;
  location?: string;
  unitOfMeasure?: { unit?: string; multiplier?: number };
}

export interface MeterValue201 {
  timestamp: string;
  sampledValue: SampledValue201[];
}

export interface TransactionEventRequest201 {
  eventType: 'Started' | 'Updated' | 'Ended';
  timestamp: string;
  triggerReason: string;
  seqNo: number;
  offline?: boolean;
  reservationId?: number;
  transactionInfo: { transactionId: string; chargingState?: string; stoppedReason?: string; remoteStartId?: number };
  evse?: { id: number; connectorId?: number };
  idToken?: { idToken: string; type: IdTokenType };
  meterValue?: MeterValue201[];
}

export interface TransactionEventResponse201 {
  idTokenInfo?: IdTokenInfo201;
}

export interface TransactionContext {
  stationId: string;
  connectionId: string;
  ocppMessageId: string;
  receivedAt: Date;
}

/** `value * 10^multiplier`, rounded to 15 significant digits so 1.1e3 becomes "1100", not "1100.0000000000002". */
function scaled(value: number, multiplier: number | undefined): string {
  if (!multiplier) return String(value);
  return String(Number((value * 10 ** multiplier).toPrecision(15)));
}

/** Numeric 2.0.1 sampled values become the canonical string form with the unit multiplier applied (T11). */
export function toCanonicalSampledValue(v: SampledValue201): SampledValue {
  return {
    value: scaled(v.value, v.unitOfMeasure?.multiplier),
    ...(v.context !== undefined && { context: v.context }),
    ...(v.measurand !== undefined && { measurand: v.measurand }),
    ...(v.phase !== undefined && { phase: v.phase }),
    ...(v.location !== undefined && { location: v.location }),
    ...(v.unitOfMeasure?.unit !== undefined && { unit: v.unitOfMeasure.unit }),
  };
}

export function toCanonicalMeterValues(values: readonly MeterValue201[]): MeterValue[] {
  return values.map((mv) => ({ timestamp: mv.timestamp, sampledValue: mv.sampledValue.map(toCanonicalSampledValue) }));
}

/** Fields common to Started, Updated and Ended. The idToken is not included. */
export function canonicalTransactionFields(p: TransactionEventRequest201) {
  return {
    transactionId: p.transactionInfo.transactionId,
    seqNo: p.seqNo,
    timestamp: p.timestamp,
    triggerReason: p.triggerReason,
    ...(p.evse !== undefined && { evseId: p.evse.id }),
    ...(p.evse?.connectorId !== undefined && { connectorId: p.evse.connectorId }),
    ...(p.transactionInfo.chargingState !== undefined && { chargingState: p.transactionInfo.chargingState }),
    ...(p.transactionInfo.stoppedReason !== undefined && { stoppedReason: p.transactionInfo.stoppedReason }),
    ...(p.reservationId !== undefined && { reservationId: p.reservationId }),
    ...(p.meterValue !== undefined && { meterValue: toCanonicalMeterValues(p.meterValue) }),
  };
}

/** Payload must already be schema-validated and have `eventType === 'Started'`. */
export function toCanonicalTransactionEventStarted(ctx: TransactionContext, p: TransactionEventRequest201): TransactionEventStartedRequest {
  return {
    stationId: ctx.stationId,
    ocppVersion: '2.0.1',
    connectionId: ctx.connectionId,
    ocppMessageId: ctx.ocppMessageId,
    receivedAt: ctx.receivedAt.toISOString(),
    eventType: 'Started',
    ...canonicalTransactionFields(p),
    ...(p.idToken !== undefined && { idToken: { idToken: p.idToken.idToken, type: p.idToken.type } }),
    // Set when the transaction answers a RequestStartTransaction (ADR 0008 D5b).
    ...(p.transactionInfo.remoteStartId !== undefined && { remoteStartId: p.transactionInfo.remoteStartId }),
  };
}

/** `idTokenInfo` only when the station sent an idToken and a decision exists. */
export function fromTransactionEventStartedDecision(d: TransactionEventStartedDecision, sentIdToken: boolean): TransactionEventResponse201 {
  return sentIdToken && d.authorizationStatus !== null
    ? { idTokenInfo: { status: d.authorizationStatus, ...groupIdTokenOf(d.driverGroupToken) } }
    : {};
}
