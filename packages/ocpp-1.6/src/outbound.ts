/** Protocol adapter: canonical ClaimedCommand -> OCPP 1.6 RemoteStartTransaction / RemoteStopTransaction (ADR 0008). */
import type { ClaimedCommand, CommandType } from '@csms/contracts';
import {
  OutboundPayloadError,
  validateRemoteStartRequest,
  validateRemoteStopRequest,
} from './validation.js';

export interface RemoteStartTransactionRequest16 {
  idTag: string;
  connectorId?: number;
}
export interface RemoteStopTransactionRequest16 {
  transactionId: number;
}

const ACTIONS: Record<CommandType, string> = {
  RemoteStart: 'RemoteStartTransaction',
  RemoteStop: 'RemoteStopTransaction',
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

/** Payload for the CALL of a claimed command, schema-checked. Throws OutboundPayloadError. */
export function toOutboundPayload(command: ClaimedCommand): unknown {
  return command.commandType === 'RemoteStart' ? toRemoteStartTransaction(command) : toRemoteStopTransaction(command);
}
