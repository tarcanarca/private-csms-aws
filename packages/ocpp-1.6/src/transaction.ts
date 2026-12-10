/** Protocol adapter: OCPP 1.6 StartTransaction <-> canonical contracts. */
import type { StartTransactionDecision, StartTransactionRequest } from '@csms/contracts';
import type { MessageContext, IdTagInfo16 } from './authorize.js';
import { ErrorCode, OcppCallError } from './errors.js';

export interface StartTransactionRequest16 {
  connectorId: number;
  idTag: string;
  meterStart: number;
  timestamp: string;
  reservationId?: number;
}

export interface StartTransactionResponse16 {
  transactionId: number;
  idTagInfo: IdTagInfo16;
}

/** Payload must already be schema-validated. Value rules the schema cannot express are checked here. */
export function toCanonicalStartTransaction(
  ctx: MessageContext & { receivedAt: Date },
  p: StartTransactionRequest16,
): StartTransactionRequest {
  if (p.connectorId < 1) {
    throw new OcppCallError(ErrorCode.PropertyConstraintViolation, '/connectorId must be greater than 0');
  }
  if (p.meterStart < 0) {
    throw new OcppCallError(ErrorCode.PropertyConstraintViolation, '/meterStart must not be negative');
  }
  return {
    stationId: ctx.stationId,
    ocppVersion: '1.6',
    connectionId: ctx.connectionId,
    ocppMessageId: ctx.ocppMessageId,
    receivedAt: ctx.receivedAt.toISOString(),
    connectorId: p.connectorId,
    idTag: p.idTag,
    meterStartWh: p.meterStart,
    timestamp: p.timestamp,
    ...(p.reservationId !== undefined && { reservationId: p.reservationId }),
  };
}

export function fromStartTransactionDecision(d: StartTransactionDecision): StartTransactionResponse16 {
  return {
    transactionId: d.transactionId,
    idTagInfo: { status: d.authorizationStatus, ...(d.driverGroupToken !== undefined && { parentIdTag: d.driverGroupToken }) },
  };
}
