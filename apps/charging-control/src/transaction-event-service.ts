import type { TransactionEventStartedDecision, TransactionEventStartedRequest } from '@csms/contracts';
import {
  classifyIncoming,
  ConflictingEventError,
  payloadHash,
  planProjection,
  positionOf,
  recordIncoming,
  sessionEnded201Event,
  sessionStarted201Event,
  toMeterSamples,
  type Session201,
  type StartAuthorization,
  type StoredStop,
  type StreamState,
  type TransactionEventData,
  type TransactionEventRepository,
  type TransactionEventTx,
} from '@csms/domain-sessions';
import type { AccessService } from './access-service.js';
import { DEFAULT_OBSERVATION, type ObservationOptions } from './session-service.js';
import { createCounter } from '@csms/observability';

/** An OCPP 2.0.1 TransactionEvent arrived before the Started or an earlier seqNo (ADR 0007 R2) and was buffered. */
const seqGapDetected = createCounter('csms.seq_gap.detected', 'TransactionEvents buffered behind a missing Started or seqNo');

export type TransactionEventOutcome = 'applied' | 'duplicate' | 'buffered' | 'stale';

export interface IngestResult {
  outcome: TransactionEventOutcome;
  stream: StreamState;
  /** True when this event created a session that consumed a reservation (ADR 0009 D13). */
  consumedReservation?: boolean;
}

export interface IngestInput {
  stationId: string;
  transactionId: string;
  data: TransactionEventData;
  payloadHash: string;
  receivedAt: string;
  /** Present only on the sync Started path, which is the only way a session is created. */
  start?: {
    auth: StartAuthorization;
    connectionId: string;
    ocppMessageId: string;
    remoteStartId: number | null;
    /** The driver of the accepted idToken, or null (no token, or not accepted). */
    driverId?: string | null;
    /** Set when the start carried no idToken: an earlier Authorize on this connection may identify the driver (ADR 0009 D7). */
    evidenceConnectionId?: string | null;
  };
  /** Offers the new or ended session to remote commands (ADR 0008). Defaults to the default match window and the system clock. */
  observation?: ObservationOptions;
}

export interface AnomalyLog {
  warn(obj: Record<string, unknown>, msg: string): void;
}

/** The hash that tells a resend (duplicate) from a different event at the same seqNo (conflict), ADR 0007 T9. */
export function transactionEventHash(data: TransactionEventData, idTagHash: string | null = null): string {
  return payloadHash({ data, idTagHash });
}

/**
 * Store one TransactionEvent and run the projection, inside the caller's transaction (ADR 0007 T6 to T9).
 * Used by the sync Started path and by the async inbound path, so both share the stream lock and rules.
 * - Duplicate: same seqNo and hash. Nothing changes.
 * - Conflict: same seqNo with another hash, or a second Started/Ended. ConflictingEventError (422, DLQ).
 * - Otherwise the event is stored; the contiguous prefix from the Started seqNo is applied.
 */
export async function ingestTransactionEvent(
  tx: TransactionEventTx,
  input: IngestInput,
  log?: AnomalyLog,
): Promise<IngestResult> {
  const { stationId, transactionId, data } = input;
  const locked = await tx.lockStream(stationId, transactionId);
  const existing = await tx.findEventHash(stationId, transactionId, data.seqNo);
  const c = classifyIncoming(locked, existing, { eventType: data.eventType, seqNo: data.seqNo, payloadHash: input.payloadHash });
  if (c.kind === 'duplicate') return { outcome: 'duplicate', stream: locked };
  if (c.kind === 'conflict') throw new ConflictingEventError(`Transaction ${transactionId}: ${c.reason ?? 'conflict'}`);

  await tx.insertEvent({ stationId, transactionId, data, payloadHash: input.payloadHash, receivedAt: input.receivedAt });
  const recorded = recordIncoming(locked, data);
  const { steps, next } = planProjection(recorded, await tx.listUnappliedEvents(stationId, transactionId));

  let session: Session201 | null = recorded.sessionId ? await tx.getSession201(recorded.sessionId) : null;
  let stop: StoredStop | null = null;
  let consumedReservation = false;
  const observation = input.observation ?? DEFAULT_OBSERVATION;
  const applied: number[] = [];
  for (const step of steps) {
    switch (step.kind) {
      case 'createSession': {
        if (!input.start) throw new Error(`Transaction ${transactionId}: Started applied without start context`);
        const d = step.data;
        session = await tx.createSession201({
          stationId,
          transactionId,
          evseId: d.evseId ?? null,
          connectorId: d.connectorId ?? null,
          idTagHash: input.start.auth.idTagHash,
          idTagHint: input.start.auth.idTagHint,
          authorizationStatus: input.start.auth.authorizationStatus,
          startedAt: new Date(d.timestamp).toISOString(),
          meterStartWh: step.meterStartWh,
          reservationId: d.reservationId ?? null,
          chargingState: d.chargingState ?? null,
          startConnectionId: input.start.connectionId,
          startOcppMessageId: input.start.ocppMessageId,
          receivedAt: input.receivedAt,
        });
        const now = observation.clock().toISOString();
        await tx.observeSessionStarted(
          {
            stationId,
            protocol: '2.0.1',
            sessionId: session.id,
            idTagHash: input.start.auth.idTagHash,
            connectorId: d.connectorId ?? null,
            evseId: d.evseId ?? null,
            remoteStartId: input.start.remoteStartId,
            observedAt: now,
          },
          observation.matchWindowMs,
          now,
        );
        // A reservation the driver holds at this station is used by this session (ADR 0009 D13).
        const used = await tx.observeReservationStart({
          stationId,
          sessionId: session.id,
          driverId: input.start.driverId ?? null,
          evidenceConnectionId: input.start.evidenceConnectionId ?? null,
          wireReservationId: d.reservationId ?? null,
          observedAt: now,
        });
        consumedReservation = used.outcome === 'consumed';
        if (used.outcome === 'none' && used.anomaly) {
          log?.warn({ stationId, transactionId, reason: used.reason }, 'session start did not consume a reservation');
        }
        break;
      }
      case 'applyMeter':
        await tx.insertMeterSamples(requireSession(session, transactionId).id, toMeterSamples(step.meterValue));
        break;
      case 'setChargingState':
        await tx.setChargingState(requireSession(session, transactionId).id, step.chargingState);
        break;
      case 'complete':
        stop = step.stop;
        await tx.completeSession201(requireSession(session, transactionId).id, step.stop);
        await tx.observeSessionEnded({ stationId, sessionId: requireSession(session, transactionId).id }, observation.clock().toISOString());
        break;
      case 'outbox': {
        const s = requireSession(session, transactionId);
        await tx.appendOutbox(step.eventType === 'SessionStarted' ? sessionStarted201Event(s) : sessionEnded201Event(s, stop!));
        break;
      }
      case 'markApplied':
        applied.push(step.seqNo);
        break;
    }
  }
  await tx.markApplied(stationId, transactionId, applied);
  const stream: StreamState = { ...next, sessionId: session?.id ?? recorded.sessionId };
  await tx.updateStream(stationId, transactionId, stream);

  if (data.eventType === 'Started') return { outcome: 'applied', stream, consumedReservation };
  if (positionOf(stream, data.seqNo) === 'outside') {
    // Stored as evidence, never applied (ADR 0007 T7). Logged without payload.
    log?.warn({ stationId, transactionId, seqNo: data.seqNo, base: stream.baseSeqNo, ended: stream.endedSeqNo }, 'TransactionEvent outside the Started..Ended range');
    return { outcome: 'stale', stream };
  }
  if (!applied.includes(data.seqNo)) {
    // Stored but not applied: the Started or an earlier seqNo has not arrived. The incident detector (Phase 6 task 7) decides
    // when waiting has gone on too long; this counts how often events arrive ahead of a gap.
    seqGapDetected.add(1);
    return { outcome: 'buffered', stream };
  }
  return { outcome: 'applied', stream };
}

function requireSession(s: Session201 | null, transactionId: string): Session201 {
  if (!s) throw new Error(`Transaction ${transactionId}: projection step without a session`);
  return s;
}

/** Canonical stored content of a Started request (no raw token, no envelope fields). */
export function startedData(req: TransactionEventStartedRequest): TransactionEventData {
  return {
    eventType: 'Started',
    seqNo: req.seqNo,
    timestamp: req.timestamp,
    triggerReason: req.triggerReason,
    ...(req.evseId !== undefined && { evseId: req.evseId }),
    ...(req.connectorId !== undefined && { connectorId: req.connectorId }),
    ...(req.chargingState !== undefined && { chargingState: req.chargingState }),
    ...(req.stoppedReason !== undefined && { stoppedReason: req.stoppedReason }),
    ...(req.reservationId !== undefined && { reservationId: req.reservationId }),
    ...(req.meterValue !== undefined && { meterValue: req.meterValue }),
  };
}

/** OCPP 2.0.1 TransactionEvent `Started`: synchronous, the session exists before the reply (ADR 0007 T8). */
export class TransactionEventService {
  constructor(
    private readonly repo: TransactionEventRepository,
    private readonly access: AccessService,
    private readonly log?: AnomalyLog,
    private readonly observation: ObservationOptions = DEFAULT_OBSERVATION,
  ) {}

  async started(req: TransactionEventStartedRequest): Promise<TransactionEventStartedDecision> {
    const tag = req.idToken ? await this.access.resolveTag(req.idToken.idToken, req.idToken.type) : null;
    const data = startedData(req);
    const hash = transactionEventHash(data, tag?.hash ?? null);
    let consumed = false;
    const stored = await this.repo.withTransaction(async (tx) => {
      // Lock order (ADR 0009 D14): the station row first, then the transaction stream that ingest locks. Before this change
      // the stream was the first lock; a reservation change and a start of this station now serialize on the station.
      await tx.lockStationForSessionStart(req.stationId);
      const { stream, consumedReservation } = await ingestTransactionEvent(
        tx,
        {
          stationId: req.stationId,
          transactionId: req.transactionId,
          data,
          payloadHash: hash,
          receivedAt: req.receivedAt,
          start: {
            auth: { idTagHash: tag?.hash ?? null, idTagHint: tag?.hint ?? null, authorizationStatus: tag?.status ?? null },
            connectionId: req.connectionId,
            ocppMessageId: req.ocppMessageId,
            remoteStartId: req.remoteStartId ?? null,
            driverId: tag?.status === 'Accepted' ? (tag.driver?.id ?? null) : null,
            // A token that was named is never second-guessed by an earlier Authorize.
            evidenceConnectionId: req.idToken ? null : req.connectionId,
          },
          observation: this.observation,
        },
        this.log,
      );
      // A resend after a lost reply is a duplicate and returns the status stored at first start (ADR 0007 T9).
      const session = stream.sessionId ? await tx.getSession201(stream.sessionId) : null;
      if (!session) throw new Error(`Transaction ${req.transactionId}: no session after Started`);
      consumed = consumedReservation === true;
      return session.authorizationStatus;
    });
    // A station that starts on its own learns its reservation from this answer (ADR 0009 D6). Only for a tag that was
    // accepted when the session started, so a resend answers the same way it did the first time. Read after the commit.
    // As in SessionService: the start that used the reservation keeps the token in its answer.
    const driverGroupToken =
      stored === 'Accepted' && tag?.driver ? (consumed ? tag.driver.groupToken : await this.access.groupTokenFor(req.stationId, tag.driver)) : undefined;
    return { authorizationStatus: stored, ...(driverGroupToken !== undefined && { driverGroupToken }) };
  }
}
