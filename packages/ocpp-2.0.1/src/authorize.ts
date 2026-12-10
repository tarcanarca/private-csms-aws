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

/** The token a 2.0.1 station matches against the `groupIdToken` of a reservation (ADR 0009 D6, D8). */
export interface GroupIdToken201 {
  idToken: string;
  type: 'Central';
}

export interface IdTokenInfo201 {
  status: AuthorizationStatus;
  groupIdToken?: GroupIdToken201;
}

/** A driver group token becomes a `Central` group id token. Never for a refused token: the decision carries none then. */
export function groupIdTokenOf(driverGroupToken: string | undefined): { groupIdToken?: GroupIdToken201 } {
  return driverGroupToken === undefined ? {} : { groupIdToken: { idToken: driverGroupToken, type: 'Central' } };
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
  return { idTokenInfo: { status: d.status, ...groupIdTokenOf(d.driverGroupToken) } };
}
