/** Protocol adapter: canonical ClaimedCommand -> OCPP 1.6 RemoteStartTransaction / RemoteStopTransaction (ADR 0008). */
import type { ClaimedCommand, CommandType } from '@csms/contracts';
import {
  OutboundPayloadError,
  validateCancelReservationRequest,
  validateRemoteStartRequest,
  validateRemoteStopRequest,
  validateReserveNowRequest,
} from './validation.js';

export interface RemoteStartTransactionRequest16 {
  idTag: string;
  connectorId?: number;
}
export interface RemoteStopTransactionRequest16 {
  transactionId: number;
}

/** ReserveNow for the whole station: connector 0 (ADR 0009 D2). The driver group token is the idTag and the parentIdTag (D8). */
export interface ReserveNowRequest16 {
  connectorId: 0;
  expiryDate: string;
  idTag: string;
  parentIdTag: string;
  reservationId: number;
}
export interface CancelReservationRequest16 {
  reservationId: number;
}

const ACTIONS: Record<CommandType, string> = {
  RemoteStart: 'RemoteStartTransaction',
  RemoteStop: 'RemoteStopTransaction',
  ReserveNow: 'ReserveNow',
  CancelReservation: 'CancelReservation',
};

/** OCPP 1.6 action name for a canonical command type. */
export function actionFor(commandType: CommandType): string {
  return ACTIONS[commandType];
}

// Error messages below must never contain the idTag.
export function toRemoteStartTransaction(command: ClaimedCommand): RemoteStartTransactionRequest16 {
  if (command.commandType !== 'RemoteStart') throw new OutboundPayloadError('Command is not a RemoteStart');
  if (command.idTag === null) throw new OutboundPayloadError('RemoteStart command has no idTag');
  // RemoteStartTransaction has no EVSE field. Refuse instead of silently dropping the operator's target.
  if (command.evseId !== null) throw new OutboundPayloadError('RemoteStartTransaction cannot carry an evseId');
  const payload: RemoteStartTransactionRequest16 = { idTag: command.idTag };
  if (command.connectorId !== null) payload.connectorId = command.connectorId;
  validateRemoteStartRequest(payload);
  return payload;
}

export function toRemoteStopTransaction(command: ClaimedCommand): RemoteStopTransactionRequest16 {
  if (command.commandType !== 'RemoteStop') throw new OutboundPayloadError('Command is not a RemoteStop');
  const raw = command.transactionId;
  if (raw === null || !/^(0|[1-9][0-9]*)$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new OutboundPayloadError('RemoteStop transactionId must be an integer for OCPP 1.6');
  }
  const payload: RemoteStopTransactionRequest16 = { transactionId: Number(raw) };
  validateRemoteStopRequest(payload);
  return payload;
}

// Error messages below must never contain the group token.
export function toReserveNow(command: ClaimedCommand): ReserveNowRequest16 {
  if (command.commandType !== 'ReserveNow') throw new OutboundPayloadError('Command is not a ReserveNow');
  const r = command.reservation;
  if (r === null) throw new OutboundPayloadError('ReserveNow command has no reservation');
  const payload: ReserveNowRequest16 = {
    connectorId: 0,
    expiryDate: r.expiresAt,
    idTag: r.driverGroupToken,
    parentIdTag: r.driverGroupToken,
    reservationId: r.wireReservationId,
  };
  validateReserveNowRequest(payload);
  return payload;
}

export function toCancelReservation(command: ClaimedCommand): CancelReservationRequest16 {
  if (command.commandType !== 'CancelReservation') throw new OutboundPayloadError('Command is not a CancelReservation');
  if (command.reservation === null) throw new OutboundPayloadError('CancelReservation command has no reservation');
  const payload: CancelReservationRequest16 = { reservationId: command.reservation.wireReservationId };
  validateCancelReservationRequest(payload);
  return payload;
}

/** Payload for the CALL of a claimed command, schema-checked. Throws OutboundPayloadError. */
export function toOutboundPayload(command: ClaimedCommand): unknown {
  switch (command.commandType) {
    case 'RemoteStart':
      return toRemoteStartTransaction(command);
    case 'RemoteStop':
      return toRemoteStopTransaction(command);
    case 'ReserveNow':
      return toReserveNow(command);
    case 'CancelReservation':
      return toCancelReservation(command);
  }
}
