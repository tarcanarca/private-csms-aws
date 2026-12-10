import type { StartTransactionDecision, StartTransactionRequest } from '@csms/contracts';
import { planSessionStart, sessionStartedEvent, type SessionRepository } from '@csms/domain-sessions';
import type { Logger } from '@csms/observability';
import { DEFAULT_COMMAND_TIMINGS } from '@csms/domain-commands';
import type { AccessService } from './access-service.js';

/** How a new session is offered to remote commands (ADR 0008). */
export interface ObservationOptions {
  matchWindowMs: number;
  clock: () => Date;
}
export const DEFAULT_OBSERVATION: ObservationOptions = { matchWindowMs: DEFAULT_COMMAND_TIMINGS.matchWindowMs, clock: () => new Date() };


export class SessionService {
  constructor(
    private readonly repo: SessionRepository,
    private readonly access: AccessService,
    private readonly log: Pick<Logger, 'warn' | 'info'> = { warn: () => undefined, info: () => undefined },
    private readonly observation: ObservationOptions = DEFAULT_OBSERVATION,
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
        // Same transaction: a remote start completes together with the session it caused (ADR 0008 D5).
        const now = this.observation.clock().toISOString();
        await tx.observeSessionStarted(
          {
            stationId: created.stationId,
            protocol: '1.6',
            sessionId: created.id,
            idTagHash: created.idTagHash,
            connectorId: created.connectorId,
            evseId: null,
            remoteStartId: null,
            observedAt: now,
          },
          this.observation.matchWindowMs,
          now,
        );
        return created;
      }
      // The conflicting insert waited for the other transaction; its row is visible to this new statement.
      const existing = await tx.findByNaturalKey(planned);
      if (!existing) throw new Error('natural key conflict without a visible session');
      this.log.info(
        {
          stationId: existing.stationId,
          connectorId: existing.connectorId,
          transactionId: existing.transactionId,
          storedOcppMessageId: existing.startOcppMessageId,
          resentOcppMessageId: planned.startOcppMessageId,
        },
        'StartTransaction matched an existing session; returning the stored transactionId',
      );
      return existing;
    });
    // A station that starts without a separate Authorize learns its reservation from this answer (ADR 0009 D6).
    const driverGroupToken =
      session.authorizationStatus === 'Accepted' && tag.driver !== null ? await this.access.groupTokenFor(req.stationId, tag.driver) : undefined;
    return {
      transactionId: session.transactionId,
      authorizationStatus: session.authorizationStatus,
      ...(driverGroupToken !== undefined && { driverGroupToken }),
    };
  }
}
