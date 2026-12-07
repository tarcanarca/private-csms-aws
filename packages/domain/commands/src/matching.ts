/** Matching of charger observations to commands (ADR 0008). Pure predicates. */
import type { OcppVersion } from '@csms/contracts';

export interface RemoteStartCommandKey {
  idTagHash: string;
  connectorId: number | null;
  evseId: number | null;
  remoteStartId: number | null;
}

export interface SessionObservation {
  idTagHash: string | null;
  connectorId: number | null;
  evseId: number | null;
  remoteStartId: number | null;
  /** ISO 8601 instant at which Control recorded the observation. */
  observedAt: string;
}

export interface RemoteStartMatchInput {
  protocol: OcppVersion;
  command: RemoteStartCommandKey;
  observation: SessionObservation;
  /** ISO 8601 instant. */
  dispatchedAt: string;
  matchWindowMs: number;
}

/** True when `at` lies in [dispatchedAt, dispatchedAt + windowMs]. Unparsable instants never match. */
export function withinMatchWindow(at: string, dispatchedAt: string, windowMs: number): boolean {
  const t = Date.parse(at);
  const from = Date.parse(dispatchedAt);
  if (Number.isNaN(t) || Number.isNaN(from) || !(windowMs >= 0)) return false;
  return t >= from && t <= from + windowMs;
}

/**
 * 2.0.1: `remoteStartId` when command and observation both carry one, else `idTagHash` plus EVSE.
 * 1.6: `idTagHash` plus connector; a command without connector matches any connector.
 * A command that names an EVSE or connector does not match an observation without one.
 */
export function matchesRemoteStart(input: RemoteStartMatchInput): boolean {
  const { protocol, command, observation, dispatchedAt, matchWindowMs } = input;
  if (!withinMatchWindow(observation.observedAt, dispatchedAt, matchWindowMs)) return false;
  if (protocol === '2.0.1') {
    if (command.remoteStartId !== null && observation.remoteStartId !== null) {
      return command.remoteStartId === observation.remoteStartId;
    }
    return (
      observation.idTagHash !== null &&
      command.idTagHash === observation.idTagHash &&
      (command.evseId === null || command.evseId === observation.evseId)
    );
  }
  return (
    observation.idTagHash !== null &&
    command.idTagHash === observation.idTagHash &&
    (command.connectorId === null || command.connectorId === observation.connectorId)
  );
}

/** A remote stop completes when its target session ends (StopTransaction or TransactionEvent Ended). */
export function matchesRemoteStopCompletion(targetSessionId: string, endedSessionId: string): boolean {
  return targetSessionId === endedSessionId;
}
