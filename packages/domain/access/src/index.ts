/**
 * Access rules: drivers, RFID tags and the authorization decision.
 * No I/O. Hashing is deterministic computation over a pepper supplied by the caller.
 */
import { createHmac } from 'node:crypto';
import type { AuthorizationStatus } from '@csms/contracts';

export * from './ports.js';

/** What the authorization decision needs to know about an enrolled tag. */
export interface TagForAuthorization {
  blocked: boolean;
  driverActive: boolean;
}

/**
 * Decide the idTagInfo status for a tag. `null` means the tag is not enrolled.
 *
 * FOLLOW-UP(ADR-0006 F1): a blocked tag and a tag of a deactivated driver return Invalid in Phase 2.
 * When Blocked (and Expired) are introduced, both cases must return Blocked instead.
 */
export function decideAuthorization(tag: TagForAuthorization | null): AuthorizationStatus {
  if (tag === null) return 'Invalid';
  if (tag.blocked) return 'Invalid'; // FOLLOW-UP(ADR-0006 F1): Blocked
  if (!tag.driverActive) return 'Invalid'; // FOLLOW-UP(ADR-0006 F1): Blocked
  return 'Accepted';
}

/**
 * OCPP 2.0.1 token types that identify a card or key fob and are looked up in the tag table (ADR 0007 R4).
 * ASSUMPTION(ADR-0007 R8): Local and Central tokens are treated like RFID tags.
 */
export const TAG_TABLE_TOKEN_TYPES: ReadonlySet<string> = new Set(['ISO14443', 'ISO15693', 'Local', 'Central']);

/** `undefined` is a 1.6 idTag, which is always looked up. Any other 2.0.1 type is answered Invalid without a lookup. */
export function usesTagTable(idTokenType: string | undefined): boolean {
  return idTokenType === undefined || TAG_TABLE_TOKEN_TYPES.has(idTokenType);
}

/** OCPP idTokens are case-insensitive (1.6 and 2.0.1), so tags are compared in upper case. */
export function normalizeIdTag(idTag: string): string {
  return idTag.trim().toUpperCase();
}

/** Masked hint shown to operators: the last four characters, or nothing for tags of four or fewer. */
export function maskIdTag(idTag: string): string {
  const n = normalizeIdTag(idTag);
  return n.length > 4 ? `****${n.slice(-4)}` : '****';
}

export const MIN_PEPPER_BYTES = 32;

/** Keyed hash of a tag. The pepper is a secret, so a database dump alone cannot be brute-forced over the small tag space. */
export class IdTagHasher {
  private readonly pepper: Buffer;

  constructor(pepper: string) {
    this.pepper = Buffer.from(pepper, 'utf8');
    if (this.pepper.length < MIN_PEPPER_BYTES) {
      throw new Error(`IDTAG_PEPPER must be at least ${MIN_PEPPER_BYTES} bytes`);
    }
  }

  /** Hex HMAC-SHA256 of the normalized tag. */
  hash(idTag: string): string {
    return createHmac('sha256', this.pepper).update(normalizeIdTag(idTag), 'utf8').digest('hex');
  }
}
