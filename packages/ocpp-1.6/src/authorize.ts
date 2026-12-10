/** Protocol adapter: OCPP 1.6 Authorize <-> canonical contracts. */
import type { AuthorizeDecision, AuthorizeRequest } from '@csms/contracts';

export interface AuthorizeRequest16 {
  idTag: string;
}

export interface IdTagInfo16 {
  status: 'Accepted' | 'Blocked' | 'Expired' | 'Invalid' | 'ConcurrentTx';
  expiryDate?: string;
  parentIdTag?: string;
}

export interface AuthorizeResponse16 {
  idTagInfo: IdTagInfo16;
}

export interface MessageContext {
  stationId: string;
  connectionId: string;
  ocppMessageId: string;
}

/** Payload must already be schema-validated. */
export function toCanonicalAuthorize(ctx: MessageContext, p: AuthorizeRequest16): AuthorizeRequest {
  return {
    stationId: ctx.stationId,
    ocppVersion: '1.6',
    connectionId: ctx.connectionId,
    ocppMessageId: ctx.ocppMessageId,
    idTag: p.idTag,
  };
}

/** A driver group token becomes `parentIdTag`, the field a 1.6 station matches against a reservation (ADR 0009 D6, D8). */
export function fromAuthorizeDecision(d: AuthorizeDecision): AuthorizeResponse16 {
  return { idTagInfo: { status: d.status, ...(d.driverGroupToken !== undefined && { parentIdTag: d.driverGroupToken }) } };
}
