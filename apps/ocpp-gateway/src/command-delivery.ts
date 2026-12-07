import { randomUUID } from 'node:crypto';
import {
  commandOutcomeIdempotencyKey,
  type ClaimedCommand,
  type CommandOutcomeKind,
  type InboundEventEnvelope,
} from '@csms/contracts';
import type { InboundPublisher } from '@csms/messaging';
import type { Logger } from '@csms/observability';
import * as ocpp16 from '@csms/ocpp-1.6';
import * as ocpp201 from '@csms/ocpp-2.0.1';
import type { ControlPort } from './control-client.js';
import { ControlUnavailableError } from './control-client.js';
import type { PendingResult } from './pending-calls.js';
import type { ConnectionDirectory, ConnectionHandle, Subprotocol } from './server.js';

export type DeliveryResult =
  | { delivered: true; commandId: string; attemptId: string; outcome: CommandOutcomeKind }
  | {
      delivered: false;
      commandId: string;
      reason: 'no_local_connection' | 'no_epoch' | 'fenced' | 'not_claimable' | 'control_unavailable' | 'local_validation';
    };

export interface CommandDeliveryOptions {
  gatewayInstanceId: string;
  commandResponseTimeoutMs: number;
  clock?: () => Date;
  /** Outcome publish retries: one delay per retry after the first attempt. Default 100 ms, 500 ms, 2 s. */
  publishRetryDelaysMs?: readonly number[];
  newMessageId?: () => string;
}

const PROTOCOLS = {
  'ocpp1.6': {
    ocppVersion: '1.6',
    actionFor: ocpp16.actionFor,
    toPayload: ocpp16.toOutboundPayload,
    serializeCall: ocpp16.serializeCall,
    parseResponse: { RemoteStart: ocpp16.parseRemoteStartResponse, RemoteStop: ocpp16.parseRemoteStopResponse },
  },
  'ocpp2.0.1': {
    ocppVersion: '2.0.1',
    actionFor: ocpp201.actionFor,
    toPayload: ocpp201.toOutboundPayload,
    serializeCall: ocpp201.serializeCall,
    parseResponse: { RemoteStart: ocpp201.parseRemoteStartResponse, RemoteStop: ocpp201.parseRemoteStopResponse },
  },
} as const satisfies Record<Subprotocol, unknown>;

const CALL_ERROR_CODE = /^[A-Za-z]{1,40}$/;

/**
 * Delivers claimed commands to locally connected stations (ADR 0008).
 *
 * Invariants:
 * - A command is sent at most once. Nothing here resends after a timeout, a lost socket or an error.
 * - Nothing is sent unless Control's fenced claim succeeded with this connection's epoch.
 * - The raw idTag exists only inside the claimed command and the CALL frame. It is never logged, put in an error,
 *   or put in the outcome envelope.
 * - Every claimed command ends in exactly one published outcome, unless the publish itself keeps failing; then the
 *   stale-dispatch sweep in Control moves the command from Dispatched to Indeterminate.
 *
 * "Sent at most once" comes from the conditional Queued -> Dispatched claim in Control, not from a sent marker.
 * `sent_at` is not set in Phase 4 and there is no Control API for it. A failed write (socket not open at send time)
 * is a definite `CallError` with detail `not_sent`; only a loss after a successful write is `ConnectionLost`.
 */
export class CommandDelivery {
  private readonly clock: () => Date;
  private readonly retryDelays: readonly number[];
  private readonly newMessageId: () => string;
  /** One CALL at a time per station (OCPP allows one outstanding CALL). */
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(
    private readonly connections: ConnectionDirectory,
    private readonly control: ControlPort,
    private readonly publisher: InboundPublisher,
    private readonly logger: Logger,
    private readonly opts: CommandDeliveryOptions,
  ) {
    this.clock = opts.clock ?? (() => new Date());
    this.retryDelays = opts.publishRetryDelaysMs ?? [100, 500, 2_000];
    this.newMessageId = opts.newMessageId ?? randomUUID;
  }

  /** Claims one command and sends it on the station's local connection. Throws only on programming errors. */
  deliver(stationId: string, commandId: string): Promise<DeliveryResult> {
    const prev = this.chains.get(stationId) ?? Promise.resolve();
    const run = prev.then(() => this.deliverNow(stationId, commandId));
    const tail = run.catch(() => undefined);
    this.chains.set(stationId, tail);
    void tail.then(() => {
      if (this.chains.get(stationId) === tail) this.chains.delete(stationId);
    });
    return run;
  }

  /** Delivers the station's Queued commands one after another in creation order (after an epoch was obtained). */
  async deliverQueued(stationId: string): Promise<DeliveryResult[]> {
    let queued;
    try {
      queued = await this.control.listQueuedCommands(stationId);
    } catch (err) {
      this.logger.warn({ stationId, err: (err as Error).message }, 'listing queued commands failed');
      return [];
    }
    const ordered = [...queued].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const results: DeliveryResult[] = [];
    for (const c of ordered) {
      const r = await this.deliver(stationId, c.id);
      results.push(r);
      // Fenced or no connection: the rest would fail the same way.
      if (!r.delivered && (r.reason === 'fenced' || r.reason === 'no_local_connection' || r.reason === 'no_epoch')) break;
    }
    return results;
  }

  private async deliverNow(stationId: string, commandId: string): Promise<DeliveryResult> {
    const log = this.logger.child({ stationId, commandId });
    const connection = this.connections.getConnection(stationId);
    if (!connection) return { delivered: false, commandId, reason: 'no_local_connection' };
    if (connection.epoch === null) return { delivered: false, commandId, reason: 'no_epoch' };
    const ocppMessageId = this.newMessageId();
    try {
      const claim = await this.control.claimCommand(commandId, {
        stationId,
        connectionId: connection.connectionId,
        connectionEpoch: connection.epoch,
        gatewayInstanceId: this.opts.gatewayInstanceId,
        ocppMessageId,
      });
      if (claim.kind !== 'claimed') {
        log.info({ reason: claim.kind }, 'command not claimed; nothing sent');
        return { delivered: false, commandId, reason: claim.kind };
      }
      return await this.sendClaimed(connection, claim.command, ocppMessageId, log);
    } catch (err) {
      if (err instanceof ControlUnavailableError) {
        // The claim may have been applied. Nothing was sent; the sweep makes a lost claim Indeterminate.
        log.warn({ err: err.message }, 'claim failed; nothing sent');
        return { delivered: false, commandId, reason: 'control_unavailable' };
      }
      throw err;
    }
  }

  private async sendClaimed(
    connection: ConnectionHandle,
    command: ClaimedCommand,
    ocppMessageId: string,
    log: Logger,
  ): Promise<DeliveryResult> {
    const proto = PROTOCOLS[connection.protocol];
    const { commandId, attemptId, stationId } = command;
    const publish = (outcome: CommandOutcomeKind, detail?: string) =>
      this.publishOutcome(connection, stationId, ocppMessageId, command, outcome, detail);

    let frame: string;
    try {
      frame = proto.serializeCall(ocppMessageId, proto.actionFor(command.commandType), proto.toPayload(command));
    } catch (err) {
      // Our own request is invalid: a local bug. Log only the schema errors (they hold paths, never values).
      const reason = err instanceof Error && err.name === 'OutboundPayloadError' ? err.message : 'unexpected error';
      log.error({ attemptId, reason }, 'outbound payload failed local validation; not sending');
      await publish('CallError', 'local_validation');
      return { delivered: false, commandId, reason: 'local_validation' };
    }

    // Register before writing, so a fast response cannot arrive first.
    const pending = connection.pendingCalls.register(ocppMessageId, this.opts.commandResponseTimeoutMs);
    let notSent = false;
    try {
      connection.send(frame);
    } catch {
      // The socket was not open (or refused the write), so the CALL was provably not written. Clear the pending
      // entry and its timer, and report a definite outcome instead of an ambiguous one.
      notSent = true;
      connection.pendingCalls.failOne(ocppMessageId);
    }
    const settled = await pending;
    const { outcome, detail } = notSent
      ? { outcome: 'CallError' as const, detail: 'not_sent' }
      : mapOutcome(settled, command.commandType, proto.parseResponse);
    log.info({ attemptId, outcome }, 'command outcome');
    await publish(outcome, detail);
    return { delivered: true, commandId, attemptId, outcome };
  }

  private async publishOutcome(
    connection: ConnectionHandle,
    stationId: string,
    ocppMessageId: string,
    command: ClaimedCommand,
    outcome: CommandOutcomeKind,
    detail: string | undefined,
  ): Promise<void> {
    const now = this.clock().toISOString();
    const envelope: InboundEventEnvelope = {
      schemaVersion: 1,
      idempotencyKey: commandOutcomeIdempotencyKey(command.commandId, command.attemptId),
      stationId,
      ocppVersion: PROTOCOLS[connection.protocol].ocppVersion,
      connectionId: connection.connectionId,
      ocppMessageId,
      receivedAt: now,
      eventType: 'CommandOutcome',
      payload: {
        commandId: command.commandId,
        attemptId: command.attemptId,
        outcome,
        ...(detail !== undefined && { detail }),
        observedAt: now,
      },
    };
    for (let attempt = 0; ; attempt++) {
      try {
        await this.publisher.publish(envelope);
        return;
      } catch (err) {
        const delay = this.retryDelays[attempt];
        if (delay === undefined) {
          // Control still has the command as Dispatched. The stale-dispatch sweep (response timeout + 30 s)
          // moves it to Indeterminate, so the operator sees the ambiguity instead of losing it.
          this.logger.error(
            { stationId, commandId: command.commandId, attemptId: command.attemptId, outcome, err: (err as Error).message },
            'command outcome could not be published; the stale-dispatch sweep will mark it Indeterminate',
          );
          return;
        }
        this.logger.warn({ commandId: command.commandId, attempt: attempt + 1, err: (err as Error).message }, 'outcome publish failed; retrying');
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
    }
  }
}

function mapOutcome(
  r: PendingResult,
  commandType: ClaimedCommand['commandType'],
  parsers: Record<ClaimedCommand['commandType'], (payload: unknown) => ocpp16.OutboundResponse>,
): { outcome: CommandOutcomeKind; detail?: string } {
  switch (r.kind) {
    case 'timeout':
      return { outcome: 'Timeout' };
    case 'connection_lost':
      return { outcome: 'ConnectionLost' };
    case 'error':
      // The station chooses the code; accept only a plain word so nothing else can ride into the envelope.
      return { outcome: 'CallError', detail: CALL_ERROR_CODE.test(r.code) ? r.code : 'Unknown' };
    case 'result': {
      const parsed = parsers[commandType](r.payload);
      return parsed.ok ? { outcome: parsed.status } : { outcome: 'InvalidResponse', detail: 'schema_violation' };
    }
  }
}
