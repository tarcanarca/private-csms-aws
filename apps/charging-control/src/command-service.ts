import type {
  ClaimCommandRequest,
  ClaimedCommand,
  ClaimRejectionCode,
  CommandAttemptView,
  CommandState,
  CommandView,
  InternalCommandView,
  RemoteStartRequest,
  RemoteStopRequest,
  SweepResult,
} from '@csms/contracts';
import { NotFoundError } from '@csms/domain-access';
import {
  DEFAULT_COMMAND_TIMINGS,
  resolveTtlSeconds,
  type CommandRepository,
  type CommandTimings,
  type StoredAttempt,
  type StoredCommand,
} from '@csms/domain-commands';
import type { SessionReadRepository } from '@csms/domain-sessions';
import type { StationRepository } from '@csms/domain-stations';
import type { Logger } from '@csms/observability';
import type { AccessService } from './access-service.js';

/** The tag is not enrolled, is blocked, or its driver is inactive. The message never contains the tag. 422. */
export class TagNotEligibleError extends Error {
  constructor() {
    super('idTag is not an active, enrolled tag');
    this.name = 'TagNotEligibleError';
  }
}
/** The request names a target the station's OCPP version cannot express (evseId on a 1.6 station). 422. */
export class UnsupportedTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedTargetError';
  }
}
/** The Idempotency-Key was already used for a different request. 422. */
export class ConflictingIdempotencyKeyError extends Error {
  constructor() {
    super('Idempotency-Key was already used with a different request');
    this.name = 'ConflictingIdempotencyKeyError';
  }
}
/** RemoteStop target exists but is not Active. 409. */
export class SessionNotActiveError extends Error {
  constructor() {
    super('Session is not active');
    this.name = 'SessionNotActiveError';
  }
}
/** A non-terminal RemoteStart exists for the same station and tag. 409 `start_already_pending`. Never contains the tag. */
export class StartAlreadyPendingError extends Error {
  constructor(readonly blockingCommandId: string, readonly blockingState: CommandState) {
    super(`A remote start for this station and tag is still open: command ${blockingCommandId} is ${blockingState}`);
    this.name = 'StartAlreadyPendingError';
  }
}
/** Claim refused. 409 with `code` as the error code. */
export class ClaimRejectedError extends Error {
  constructor(readonly code: ClaimRejectionCode) {
    super(
      code === 'fenced'
        ? 'Stale connection epoch or connection'
        : code === 'capability_pending'
          ? 'Waiting for a reservation capability probe on this connection'
          : 'Command is not claimable',
    );
    this.name = 'ClaimRejectedError';
  }
}

export interface CommandResult {
  command: CommandView;
  /** False when the Idempotency-Key matched an existing command. */
  created: boolean;
}

/** Remote start and stop commands. Raw idTags exist only in `dispatch_payload` until the command is terminal (ADR 0008 D5a). */
export class CommandService {
  constructor(
    private readonly repo: CommandRepository,
    private readonly access: AccessService,
    private readonly stations: Pick<StationRepository, 'getStation'>,
    private readonly sessions: Pick<SessionReadRepository, 'getSession'>,
    private readonly timings: CommandTimings = DEFAULT_COMMAND_TIMINGS,
    private readonly log: Pick<Logger, 'info' | 'warn'> = { info: () => undefined, warn: () => undefined },
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /**
   * Idempotent on `idempotencyKey`. A replay is compared with the persisted fields (station, type, connector, EVSE,
   * tag hash), not with the TTL: the TTL is relative to the first request.
   */
  async createRemoteStart(stationId: string, idempotencyKey: string, req: RemoteStartRequest): Promise<CommandResult> {
    const station = await this.stations.getStation(stationId);
    if (!station) throw new NotFoundError('Station');
    if (req.evseId !== undefined && station.protocolVersion === '1.6') {
      throw new UnsupportedTargetError('evseId is not supported for OCPP 1.6 stations; use connectorId');
    }
    const tag = await this.access.resolveTag(req.idTag);
    const same = (c: StoredCommand) =>
      c.commandType === 'RemoteStart' && c.stationId === stationId && c.connectorId === (req.connectorId ?? null) &&
      c.evseId === (req.evseId ?? null) && c.idTagHash === tag.hash;
    const replay = await this.replay(idempotencyKey, same);
    if (replay) return replay;
    if (tag.status !== 'Accepted') throw new TagNotEligibleError();
    const now = this.clock();
    const ttl = resolveTtlSeconds(req.ttlSeconds, this.timings);
    const { command, created } = await this.repo.withTransaction(async (tx) => {
      // Review finding 3: a second live start for the same station and tag could start a second session, e.g. while the
      // first is Indeterminate. The lookup takes an advisory lock, so two concurrent creates with different keys serialize.
      // A replay of the same key must still return the existing command, so it is checked first inside the lock.
      const blocking = await tx.lockAndFindLiveRemoteStart(stationId, tag.hash, now.toISOString());
      if (blocking && (await tx.findByIdempotencyKey(idempotencyKey)) === null) {
        throw new StartAlreadyPendingError(blocking.id, blocking.state);
      }
      return tx.insertCommand(
        {
          requestIdempotencyKey: idempotencyKey,
          stationId,
          commandType: 'RemoteStart',
          connectorId: req.connectorId ?? null,
          evseId: req.evseId ?? null,
          sessionId: null,
          remoteStartId: null,
          idTagHash: tag.hash,
          idTagHint: tag.hint,
          dispatchPayload: { idTag: req.idTag },
          expiresAt: new Date(now.getTime() + ttl * 1000).toISOString(),
        },
        now.toISOString(),
      );
    });
    if (!created && !same(command)) throw new ConflictingIdempotencyKeyError();
    this.log.info({ commandId: command.id, stationId, commandType: 'RemoteStart', created }, 'Remote command accepted');
    return { command: toView(command, []), created };
  }

  async createRemoteStop(sessionId: string, idempotencyKey: string, req: RemoteStopRequest): Promise<CommandResult> {
    const session = await this.sessions.getSession(sessionId);
    if (!session) throw new NotFoundError('Session');
    const same = (c: StoredCommand) => c.commandType === 'RemoteStop' && c.stationId === session.stationId && c.sessionId === session.id;
    const replay = await this.replay(idempotencyKey, same);
    if (replay) return replay;
    if (session.state !== 'Active') throw new SessionNotActiveError();
    const now = this.clock();
    const ttl = resolveTtlSeconds(req.ttlSeconds, this.timings);
    const { command, created } = await this.repo.withTransaction((tx) =>
      tx.insertCommand(
        {
          requestIdempotencyKey: idempotencyKey,
          stationId: session.stationId,
          commandType: 'RemoteStop',
          connectorId: session.connectorId,
          evseId: session.evseId,
          sessionId: session.id,
          remoteStartId: null,
          idTagHash: null,
          idTagHint: null,
          dispatchPayload: { transactionId: session.transactionId },
          expiresAt: new Date(now.getTime() + ttl * 1000).toISOString(),
        },
        now.toISOString(),
      ),
    );
    if (!created && !same(command)) throw new ConflictingIdempotencyKeyError();
    this.log.info({ commandId: command.id, stationId: command.stationId, commandType: 'RemoteStop', created }, 'Remote command accepted');
    return { command: toView(command, []), created };
  }

  private async replay(key: string, same: (c: StoredCommand) => boolean): Promise<CommandResult | null> {
    const existing = await this.repo.withTransaction((tx) => tx.findByIdempotencyKey(key));
    if (!existing) return null;
    if (!same(existing)) throw new ConflictingIdempotencyKeyError();
    return { command: await this.view(existing), created: false };
  }

  async getCommand(id: string): Promise<CommandView | null> {
    const c = await this.repo.withTransaction((tx) => tx.findById(id));
    return c ? this.view(c) : null;
  }

  /** Operator list, newest first, at most `limit` (default 100). */
  async listCommands(filter: { stationId?: string; state?: CommandState }, limit = 100): Promise<CommandView[]> {
    const rows = await this.repo.withTransaction((tx) => tx.list(filter, limit));
    return Promise.all(rows.map((c) => this.view(c)));
  }

  async internalGet(id: string): Promise<InternalCommandView | null> {
    const c = await this.repo.withTransaction((tx) => tx.findById(id));
    return c ? toInternal(c) : null;
  }

  /** Queued and not expired, creation order. */
  async internalListQueuedForStation(stationId: string): Promise<InternalCommandView[]> {
    const rows = await this.repo.withTransaction((tx) => tx.listQueuedForStation(stationId, this.clock().toISOString()));
    return rows.map(toInternal);
  }

  /** Fenced claim for the owning gateway. Throws NotFoundError (unknown command) or ClaimRejectedError. */
  async claim(commandId: string, req: ClaimCommandRequest): Promise<ClaimedCommand> {
    const now = this.clock().toISOString();
    const result = await this.repo.withTransaction(async (tx) => {
      const c = await tx.findById(commandId);
      if (!c) throw new NotFoundError('Command');
      if (c.stationId !== req.stationId) return { kind: 'fenced' as const };
      return tx.claim(
        commandId,
        { connectionId: req.connectionId, connectionEpoch: req.connectionEpoch, gatewayInstanceId: req.gatewayInstanceId, ocppMessageId: req.ocppMessageId },
        now,
      );
    });
    if (result.kind !== 'claimed') {
      this.log.info({ commandId, stationId: req.stationId, reason: result.kind }, 'Command claim refused');
      throw new ClaimRejectedError(result.kind);
    }
    const c = result.command;
    const p = result.dispatchPayload;
    this.log.info({ commandId, attemptId: result.attemptId, stationId: c.stationId, commandType: c.commandType }, 'Command claimed');
    return {
      commandId: c.id,
      attemptId: result.attemptId,
      stationId: c.stationId,
      commandType: c.commandType,
      connectorId: c.connectorId,
      evseId: c.evseId,
      transactionId: typeof p['transactionId'] === 'string' ? p['transactionId'] : null,
      idTag: c.commandType === 'RemoteStart' && typeof p['idTag'] === 'string' ? p['idTag'] : null,
      remoteStartId: c.remoteStartId,
      reservation: result.reservation,
    };
  }

  /** Idempotent conditional sweeps; safe to run from several Coordinator replicas. */
  async sweep(): Promise<SweepResult> {
    const ctx = {
      now: this.clock().toISOString(),
      staleDispatchThresholdMs: this.timings.staleDispatchThresholdMs,
      matchWindowMs: this.timings.matchWindowMs,
    };
    return this.repo.withTransaction(async (tx) => ({
      expired: await tx.expireQueued(ctx),
      indeterminate: await tx.markStaleDispatched(ctx),
      failed: await tx.failUnmatchedAfterWindow(ctx),
    }));
  }

  private async view(c: StoredCommand): Promise<CommandView> {
    const attempts = await this.repo.withTransaction((tx) => tx.attemptsOf(c.id));
    return toView(c, attempts);
  }
}

function toInternal(c: StoredCommand): InternalCommandView {
  return { id: c.id, stationId: c.stationId, commandType: c.commandType, state: c.state, expiresAt: c.expiresAt, createdAt: c.createdAt };
}

function toAttemptView(a: StoredAttempt): CommandAttemptView {
  return {
    id: a.id,
    connectionId: a.connectionId,
    connectionEpoch: a.connectionEpoch,
    gatewayInstanceId: a.gatewayInstanceId,
    ocppMessageId: a.ocppMessageId,
    claimedAt: a.claimedAt,
    sentAt: a.sentAt,
    outcome: a.outcome,
    respondedAt: a.respondedAt,
  };
}

function toView(c: StoredCommand, attempts: StoredAttempt[]): CommandView {
  return {
    id: c.id,
    stationId: c.stationId,
    commandType: c.commandType,
    state: c.state,
    connectorId: c.connectorId,
    evseId: c.evseId,
    sessionId: c.sessionId ?? c.matchedSessionId,
    matchedSessionId: c.matchedSessionId,
    idTagHint: c.idTagHint,
    expiresAt: c.expiresAt,
    dispatchedAt: c.dispatchedAt,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    attempts: attempts.map(toAttemptView),
  };
}
