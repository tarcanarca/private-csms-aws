import type { StartTransactionDecision, StartTransactionRequest } from '@csms/contracts';
import { planSessionStart, sessionStartedEvent, type SessionRepository } from '@csms/domain-sessions';
import type { AccessService } from './access-service.js';

export class SessionService {
  constructor(
    private readonly repo: SessionRepository,
    private readonly access: AccessService,
  ) {}

  /**
   * Durability boundary: the transactionId exists only after COMMIT.
   * Idempotent on the natural key (station, connector, tag, timestamp, meterStart): a resend with a new
   * message id, on a new connection or through another replica returns the stored transactionId and
   * authorization status, and writes nothing.
   */
  async startTransaction(req: StartTransactionRequest): Promise<StartTransactionDecision> {
    const tag = await this.access.resolveTag(req.idTag);
    const planned = planSessionStart(req, tag);
    const session = await this.repo.withTransaction(async (tx) => {
      await tx.ensureConnector(planned.stationId, planned.connectorId);
      const created = await tx.insertSessionIfAbsent(planned);
      if (created) {
        await tx.appendOutbox(sessionStartedEvent(created));
        return created;
      }
      // The conflicting insert waited for the other transaction; its row is visible to this new statement.
      const existing = await tx.findByNaturalKey(planned);
      if (!existing) throw new Error('natural key conflict without a visible session');
      return existing;
    });
    return { transactionId: session.transactionId, authorizationStatus: session.authorizationStatus };
  }
}
