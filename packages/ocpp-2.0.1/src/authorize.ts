/** Protocol adapter: OCPP 2.0.1 Authorize <-> canonical contracts. */
import type { AuthorizationStatus, AuthorizeDecision, AuthorizeRequest, IdTokenType } from '@csms/contracts';

export interface IdToken201 {
  idToken: string;
  type: IdTokenType;
}

/** Certificate and ISO 15118 fields are accepted by the schema and ignored (ADR 0007 T4). */
export interface AuthorizeRequest201 {
  idToken: IdToken201;
  certificate?: string;
  iso15118CertificateHashData?: unknown[];
}

export interface IdTokenInfo201 {
  status: AuthorizationStatus;
}

export interface AuthorizeResponse201 {
  idTokenInfo: IdTokenInfo201;
}

export interface MessageContext {
  stationId: string;
  connectionId: string;
  ocppMessageId: string;
}

/** Payload must already be schema-validated. */
export function toCanonicalAuthorize(ctx: MessageContext, p: AuthorizeRequest201): AuthorizeRequest {
  return {
    stationId: ctx.stationId,
    ocppVersion: '2.0.1',
    connectionId: ctx.connectionId,
    ocppMessageId: ctx.ocppMessageId,
    idTag: p.idToken.idToken,
    idTokenType: p.idToken.type,
  };
}

export function fromAuthorizeDecision(d: AuthorizeDecision): AuthorizeResponse201 {
  return { idTokenInfo: { status: d.status } };
}
