/** Protocol adapter: canonical ClaimedCommand -> OCPP 2.0.1 RequestStartTransaction / RequestStopTransaction (ADR 0008). */
import type { ClaimedCommand, CommandType } from '@csms/contracts';
import {
  OutboundPayloadError,
  validateCancelReservationRequest,
  validateRemoteStartRequest,
  validateRemoteStopRequest,
  validateReserveNowRequest,
} from './validation.js';

export interface RequestStartTransactionRequest201 {
  idToken: { idToken: string; type: 'Central' };
  remoteStartId: number;
  evseId?: number;
}
export interface RequestStopTransactionRequest201 {
  transactionId: string;
}

/**
 * ReserveNow for the whole station: no `evseId` (ADR 0009 D2). The driver group token is the idToken and the groupIdToken,
 * as a Central token (D8, to be verified against the OCA specification).
 */
export interface ReserveNowRequest201 {
  id: number;
  expiryDateTime: string;
  idToken: { idToken: string; type: 'Central' };
  groupIdToken: { idToken: string; type: 'Central' };
}
export interface CancelReservationRequest201 {
  reservationId: number;
}

const ACTIONS: Record<CommandType, string> = {
  RemoteStart: 'RequestStartTransaction',
  RemoteStop: 'RequestStopTransaction',
  ReserveNow: 'ReserveNow',
  CancelReservation: 'CancelReservation',
};

/** OCPP 2.0.1 action name for a canonical command type. */
export function actionFor(commandType: CommandType): string {
  return ACTIONS[commandType];
}

// Error messages below must never contain the idToken.
export function toRequestStartTransaction(command: ClaimedCommand): RequestStartTransactionRequest201 {
  if (command.commandType !== 'RemoteStart') throw new OutboundPayloadError('Command is not a RemoteStart');
  if (command.idTag === null) throw new OutboundPayloadError('RemoteStart command has no idTag');
  if (command.remoteStartId === null) throw new OutboundPayloadError('RemoteStart command has no remoteStartId');
  // The schema allows any integer; the spec says EvseId SHALL be > 0.
  if (command.evseId !== null && command.evseId < 1) {
    throw new OutboundPayloadError('RequestStartTransaction evseId must be greater than 0');
  }
  const payload: RequestStartTransactionRequest201 = {
    idToken: { idToken: command.idTag, type: 'Central' },
    remoteStartId: command.remoteStartId,
  };
  if (command.evseId !== null) payload.evseId = command.evseId;
  validateRemoteStartRequest(payload);
  return payload;
}

export function toRequestStopTransaction(command: ClaimedCommand): RequestStopTransactionRequest201 {
  if (command.commandType !== 'RemoteStop') throw new OutboundPayloadError('Command is not a RemoteStop');
  if (command.transactionId === null) throw new OutboundPayloadError('RemoteStop command has no transactionId');
  const payload: RequestStopTransactionRequest201 = { transactionId: command.transactionId };
  validateRemoteStopRequest(payload);
  return payload;
}

// Error messages below must never contain the group token.
export function toReserveNow(command: ClaimedCommand): ReserveNowRequest201 {
  if (command.commandType !== 'ReserveNow') throw new OutboundPayloadError('Command is not a ReserveNow');
  const r = command.reservation;
  if (r === null) throw new OutboundPayloadError('ReserveNow command has no reservation');
  const payload: ReserveNowRequest201 = {
    id: r.wireReservationId,
    expiryDateTime: r.expiresAt,
    idToken: { idToken: r.driverGroupToken, type: 'Central' },
    groupIdToken: { idToken: r.driverGroupToken, type: 'Central' },
  };
  validateReserveNowRequest(payload);
  return payload;
}

export function toCancelReservation(command: ClaimedCommand): CancelReservationRequest201 {
  if (command.commandType !== 'CancelReservation') throw new OutboundPayloadError('Command is not a CancelReservation');
  if (command.reservation === null) throw new OutboundPayloadError('CancelReservation command has no reservation');
  const payload: CancelReservationRequest201 = { reservationId: command.reservation.wireReservationId };
  validateCancelReservationRequest(payload);
  return payload;
}

/** Payload for the CALL of a claimed command, schema-checked. Throws OutboundPayloadError. */
export function toOutboundPayload(command: ClaimedCommand): unknown {
  switch (command.commandType) {
    case 'RemoteStart':
      return toRequestStartTransaction(command);
    case 'RemoteStop':
      return toRequestStopTransaction(command);
    case 'ReserveNow':
      return toReserveNow(command);
    case 'CancelReservation':
      return toCancelReservation(command);
  }
}
