/** Repository port for the session module (rule P1, ADR 0003). */
import type { NewSession, OutboxEvent, SessionNaturalKey, SessionRecord } from './index.js';

export interface SessionTx {
  /** Record that the connector exists (idempotent). */
  ensureConnector(stationId: string, connectorId: number): Promise<void>;
  /**
   * Insert unless a session with the same natural key exists (`ON CONFLICT DO NOTHING`).
   * Returns the new session, or null when the key already existed.
   */
  insertSessionIfAbsent(session: NewSession): Promise<SessionRecord | null>;
  findByNaturalKey(key: SessionNaturalKey): Promise<SessionRecord | null>;
  /** Written in the same transaction as the domain change (transactional outbox). */
  appendOutbox(event: OutboxEvent): Promise<void>;
}

export interface SessionRepository {
  /** Resolves only after COMMIT. */
  withTransaction<T>(work: (tx: SessionTx) => Promise<T>): Promise<T>;
}
