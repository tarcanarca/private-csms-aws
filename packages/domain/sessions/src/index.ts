/**
 * Charging session rules. Pure: no I/O, no protocol types, no clock.
 */
import type { AuthorizationStatus, StartTransactionRequest } from '@csms/contracts';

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
