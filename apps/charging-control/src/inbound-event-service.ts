import type { InboundEventEnvelope, InboundEventOutcome } from '@csms/contracts';
import type { Logger } from '@csms/observability';
import {
  ConflictingEventError,
  UnknownTransactionError,
  decideStop,
  payloadHash,
  sessionEndedEvent,
  toMeterSamples,
  type InboundEventRepository,
  type InboundTx,
  type TransactionEventData,
} from '@csms/domain-sessions';
import { DEFAULT_OBSERVATION, type ObservationOptions } from './session-service.js';
import { ingestTransactionEvent, transactionEventHash } from './transaction-event-service.js';

/**
 * Applies async inbound events. Inbox row, domain effect and outbox row commit in one transaction.
 * - Same idempotency key + same payload: `duplicate`, no effect.
 * - Same key + different payload: ConflictingEventError (422, dead-lettered).
 * - Unknown transaction: UnknownTransactionError (409, retried, then dead-lettered). Nothing is stored.
 */
export class InboundEventService {
  constructor(
    private readonly repo: InboundEventRepository,
    private readonly log: Pick<Logger, 'warn' | 'info'> = { warn: () => undefined, info: () => undefined },
    private readonly observation: ObservationOptions = DEFAULT_OBSERVATION,
  ) {}

  process(e: InboundEventEnvelope): Promise<InboundEventOutcome> {
    const hash = payloadHash({ eventType: e.eventType, stationId: e.stationId, payload: e.payload });
    return this.repo.withTransaction(async (tx) => {
      const claim = await tx.claimInbox(e.idempotencyKey, e.eventType, hash);
      if (!claim.claimed) {
        if (claim.payloadHash !== hash) {
          throw new ConflictingEventError('Idempotency key reused with a different payload');
        }
        this.log.info(
          { idempotencyKey: e.idempotencyKey, eventType: e.eventType, stationId: e.stationId, storedOutcome: claim.outcome },
          'Inbound event already processed; skipping',
        );
        return 'duplicate';
      }
      const outcome = await this.apply(tx, e);
      await tx.setInboxOutcome(e.idempotencyKey, outcome);
      return outcome;
    });
  }

  private async apply(tx: InboundTx, e: InboundEventEnvelope): Promise<InboundEventOutcome> {
    switch (e.eventType) {
      case 'StatusNotification': {
        const p = e.payload;
        const applied = await tx.applyConnectorStatus({
          stationId: e.stationId,
          connectorId: p.connectorId,
          status: p.status,
          errorCode: p.errorCode,
          info: p.info ?? null,
          vendorId: p.vendorId ?? null,
          vendorErrorCode: p.vendorErrorCode ?? null,
          statusAt: p.timestamp ?? e.receivedAt,
        });
        return applied ? 'applied' : 'stale';
      }
      case 'MeterValues': {
        const p = e.payload;
        // Connector-level readings outside a transaction are not stored in Phase 2.
        if (p.transactionId === undefined) return 'no_transaction';
        const session = await tx.findSession(e.stationId, p.transactionId);
        if (!session) throw new UnknownTransactionError(p.transactionId);
        const samples = toMeterSamples(p.meterValue);
        const inserted = await tx.insertMeterSamples(session.id, samples);
        this.warnSkippedSamples(e, samples.length, inserted);
        return inserted > 0 ? 'applied' : 'duplicate';
      }
      case 'StopTransaction':
        return this.stop(tx, e);
      case 'TransactionEvent': {
        // OCPP 2.0.1 Updated/Ended (ADR 0007 R2, T11): stored, then applied along the contiguous seqNo prefix.
        // An event ahead of a gap or before Started is `buffered`, not retried; the projection catches up later.
        const { transactionId, ...rest } = e.payload;
        // Drop absent optional fields so the hash matches across resends (ADR 0007 T9).
        const data = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) as unknown as TransactionEventData;
        const r = await ingestTransactionEvent(
          tx,
          { stationId: e.stationId, transactionId, data, payloadHash: transactionEventHash(data), receivedAt: e.receivedAt, observation: this.observation },
          this.log,
        );
        return r.outcome;
      }
      case 'EvseStatusNotification': {
        const p = e.payload;
        const applied = await tx.applyEvseConnectorStatus({
          stationId: e.stationId, evseId: p.evseId, connectorId: p.connectorId, status: p.connectorStatus, statusAt: p.timestamp,
        });
        return applied ? 'applied' : 'stale';
      }
      case 'EvseMeterValues':
        // Standalone 2.0.1 MeterValues carry no transaction id; not stored, as for 1.6 (ADR 0007 T11).
        return 'no_transaction';
      case 'CommandOutcome': {
        // Runs under the inbox dedup of `process`. An unknown command or attempt is not retried: the row cannot appear later.
        const p = e.payload;
        const r = await tx.applyCommandOutcome({
          commandId: p.commandId,
          attemptId: p.attemptId,
          outcome: p.outcome,
          responsePayload: p.detail === undefined ? null : { detail: p.detail },
          respondedAt: p.observedAt,
        });
        if (!r.found) return 'no_transaction';
        return r.attemptUpdated ? 'applied' : 'duplicate';
      }
    }
  }

  private warnSkippedSamples(e: InboundEventEnvelope, attempted: number, inserted: number): void {
    if (inserted >= attempted) return;
    this.log.warn(
      { idempotencyKey: e.idempotencyKey, eventType: e.eventType, stationId: e.stationId, attempted, inserted },
      'Meter samples skipped as duplicates',
    );
  }

  private async stop(
    tx: InboundTx,
    e: Extract<InboundEventEnvelope, { eventType: 'StopTransaction' }>,
  ): Promise<InboundEventOutcome> {
    const p = e.payload;
    const stop = { stoppedAt: new Date(p.timestamp).toISOString(), meterStopWh: p.meterStopWh, reason: p.reason ?? null };
    // Two attempts: if a concurrent Stop wins the optimistic update (L2), re-read and judge against it.
    for (let attempt = 0; attempt < 2; attempt++) {
      const session = await tx.findSession(e.stationId, p.transactionId);
      if (!session) throw new UnknownTransactionError(p.transactionId);
      const decision = decideStop(session, p);
      if (decision === 'conflict') {
        throw new ConflictingEventError(`Transaction ${p.transactionId} already stopped with different values`);
      }
      if (decision === 'apply' && !(await tx.completeSession(session.id, session.rowVersion, stop))) continue;
      if (p.transactionData) {
        const samples = toMeterSamples(p.transactionData);
        this.warnSkippedSamples(e, samples.length, await tx.insertMeterSamples(session.id, samples));
      }
      if (decision === 'duplicate') return 'duplicate';
      await tx.appendOutbox(sessionEndedEvent(session, stop));
      // Same transaction: a remote stop completes together with the session end (ADR 0008 D5).
      await tx.observeSessionEnded({ stationId: e.stationId, sessionId: session.id }, this.observation.clock().toISOString());
      return 'applied';
    }
    throw new Error(`Transaction ${p.transactionId} changed concurrently twice`);
  }
}
