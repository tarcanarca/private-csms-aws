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
    // True when this start consumed one of the driver's reservations: the answer then still names it (ADR 0009 D6).
    let consumed = false;
    const session = await this.repo.withTransaction(async (tx) => {
      // Lock order (ADR 0009 D14): the station row first, so a reservation cannot be created, cancelled or consumed
      // concurrently with this start. Taken for a resend too: it is short, and it keeps one rule.
      await tx.lockStationForSessionStart(planned.stationId);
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
        // A reservation the driver holds at this station is used by this session (ADR 0009 D13). Only an accepted tag counts.
        const used = await tx.observeReservationStart({
          stationId: created.stationId,
          sessionId: created.id,
          driverId: tag.status === 'Accepted' ? (tag.driver?.id ?? null) : null,
          evidenceConnectionId: null,
          wireReservationId: req.reservationId ?? null,
          observedAt: now,
        });
        consumed = used.outcome === 'consumed';
        if (used.outcome === 'none' && used.anomaly) {
          // Privacy-safe: ids and a fixed reason, no tag and no token.
          this.log.warn({ stationId: created.stationId, sessionId: created.id, reason: used.reason }, 'session start did not consume a reservation');
        }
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
    // The session that just used the reservation keeps the token in its answer; otherwise it is given only while the driver
    // still has a usable reservation here. Known limit: a resend after the first start consumed the reservation gets none.
    const driverGroupToken =
      session.authorizationStatus === 'Accepted' && tag.driver !== null
        ? consumed
          ? tag.driver.groupToken
          : await this.access.groupTokenFor(req.stationId, tag.driver)
        : undefined;
    return {
      transactionId: session.transactionId,
      authorizationStatus: session.authorizationStatus,
      ...(driverGroupToken !== undefined && { driverGroupToken }),
    };
  }
}
