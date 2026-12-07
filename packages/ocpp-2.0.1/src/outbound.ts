/** Protocol adapter: canonical ClaimedCommand -> OCPP 2.0.1 RequestStartTransaction / RequestStopTransaction (ADR 0008). */
import type { ClaimedCommand, CommandType } from '@csms/contracts';
import {
  OutboundPayloadError,
  validateRemoteStartRequest,
  validateRemoteStopRequest,
} from './validation.js';

export interface RequestStartTransactionRequest201 {
  idToken: { idToken: string; type: 'Central' };
  remoteStartId: number;
  evseId?: number;
}
export interface RequestStopTransactionRequest201 {
  transactionId: string;
}

const ACTIONS: Record<CommandType, string> = {
  RemoteStart: 'RequestStartTransaction',
  RemoteStop: 'RequestStopTransaction',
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

/** Payload for the CALL of a claimed command, schema-checked. Throws OutboundPayloadError. */
export function toOutboundPayload(command: ClaimedCommand): unknown {
  return command.commandType === 'RemoteStart' ? toRequestStartTransaction(command) : toRequestStopTransaction(command);
}
