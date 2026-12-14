import type { CommandAttemptOutcome, CommandState, CommandType } from '@csms/contracts';
import {
  applyClaim,
  applyExpiry,
  applyMatchWindowElapsed,
  applyObservation,
  applyOutcome,
  applyReservationOutcome,
  applyStaleDispatch,
  isTerminal,
  matchesRemoteStart,
  matchesRemoteStopCompletion,
  NO_CHANGE,
  type ClaimInput,
  type ClaimResult,
  type CommandRepository,
  type CommandTx,
  type NewCommand,
  type OutcomeInput,
  type OutcomeResult,
  type StartObservation,
  type StopObservation,
  type StoredAttempt,
  type StoredCommand,
  type SweepContext,
} from '@csms/domain-commands';
import type { CommandObservations } from '@csms/domain-sessions';
import { withTransaction, type Pool, type Queryable } from './db.js';
import { applyReservationOperationResult } from './reservation-outcome.js';
import { currentTraceparent } from '@csms/observability';
import { commandDispatchToCompletion, commandTerminal, optimisticConflicts } from './telemetry.js';

interface CommandRow {
  id: string;
  request_idempotency_key: string;
  station_id: string;
  command_type: CommandType;
  connector_id: number | null;
  evse_id: number | null;
  session_id: string | null;
  remote_start_id: number | null;
  id_tag_hash: string | null;
  id_tag_hint: string | null;
  dispatch_payload: Record<string, unknown>;
  state: CommandState;
  expires_at: Date;
  dispatched_at: Date | null;
  matched_session_id: string | null;
  reservation_id: string | null;
  row_version: number;
  created_at: Date;
  updated_at: Date;
}

interface AttemptRow {
  id: string;
  command_id: string;
  connection_id: string;
  connection_epoch: string; // bigint arrives as text
  gateway_instance_id: string;
  ocpp_message_id: string;
  claimed_at: Date;
  sent_at: Date | null;
  outcome: CommandAttemptOutcome | null;
  response_payload: Record<string, unknown> | null;
  responded_at: Date | null;
}

const COMMAND_COLUMNS = `id, request_idempotency_key, station_id, command_type, connector_id, evse_id, session_id,
  remote_start_id, id_tag_hash, id_tag_hint, dispatch_payload, state, expires_at, dispatched_at, matched_session_id, reservation_id, row_version,
  created_at, updated_at`;
const ATTEMPT_COLUMNS = `id, command_id, connection_id, connection_epoch, gateway_instance_id, ocpp_message_id,
  claimed_at, sent_at, outcome, response_payload, responded_at`;

/** The states in which an observation can still complete a command. Derived from the domain transition. */
const OBSERVABLE_STATES: CommandState[] = (['Queued', 'Dispatched', 'Acknowledged', 'Indeterminate'] as const).filter(
  (s) => applyObservation(s) !== NO_CHANGE,
);
const TERMINAL_LIST: CommandState[] = (
  ['Queued', 'Dispatched', 'Acknowledged', 'Indeterminate', 'Completed', 'Rejected', 'Failed', 'Expired'] as const
).filter(isTerminal);

/** Dispatch payload after a state change: emptied when `$state` is terminal, so the raw idTag does not outlive the command. */
const SCRUB_IF_TERMINAL = (stateExpr: string): string =>
  `dispatch_payload = CASE WHEN ${stateExpr} = ANY('{${TERMINAL_LIST.join(',')}}'::text[]) THEN '{}'::jsonb ELSE dispatch_payload END`;

/** Non-terminal states: the command can still reach the charger or its outcome is unknown. */
const LIVE_STATES: CommandState[] = (['Queued', 'Dispatched', 'Acknowledged', 'Indeterminate'] as const).filter((s) => !isTerminal(s));
function toCommand(r: CommandRow): StoredCommand {
  return {
    id: r.id,
    requestIdempotencyKey: r.request_idempotency_key,
    stationId: r.station_id,
    commandType: r.command_type,
    connectorId: r.connector_id,
    evseId: r.evse_id,
    sessionId: r.session_id,
    remoteStartId: r.remote_start_id,
    idTagHash: r.id_tag_hash,
    idTagHint: r.id_tag_hint,
    state: r.state,
    expiresAt: r.expires_at.toISOString(),
    dispatchedAt: r.dispatched_at?.toISOString() ?? null,
    matchedSessionId: r.matched_session_id,
    reservationId: r.reservation_id,
    rowVersion: r.row_version,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

function toAttempt(r: AttemptRow): StoredAttempt {
  return {
    id: r.id,
    commandId: r.command_id,
    connectionId: r.connection_id,
    connectionEpoch: Number(r.connection_epoch),
    gatewayInstanceId: r.gateway_instance_id,
    ocppMessageId: r.ocpp_message_id,
    claimedAt: r.claimed_at.toISOString(),
    sentAt: r.sent_at?.toISOString() ?? null,
    outcome: r.outcome,
    responsePayload: r.response_payload,
    respondedAt: r.responded_at?.toISOString() ?? null,
  };
}

const MAX_VERSION_RETRIES = 5;

export function commandTx(q: Queryable): CommandTx {
  async function selectCommand(id: string): Promise<StoredCommand | null> {
    const { rows } = await q.query<CommandRow>(`SELECT ${COMMAND_COLUMNS} FROM operation.remote_command WHERE id = $1`, [id]);
    return rows[0] ? toCommand(rows[0]) : null;
  }

  async function selectByKey(key: string): Promise<StoredCommand | null> {
    const { rows } = await q.query<CommandRow>(
      `SELECT ${COMMAND_COLUMNS} FROM operation.remote_command WHERE request_idempotency_key = $1`,
      [key],
    );
    return rows[0] ? toCommand(rows[0]) : null;
  }

  /** Conditional sweep UPDATE: moves rows from one state to another, idempotent, scrubs the payload when terminal. */
  async function sweepRows(
    from: CommandState | CommandState[],
    to: CommandState,
    where: string,
    params: unknown[],
  ): Promise<Array<{ id: string; command_type: CommandType; reservation_id: string | null }>> {
    const { rows } = await q.query<{ id: string; command_type: CommandType; reservation_id: string | null }>(
      `UPDATE operation.remote_command SET state = $1, row_version = row_version + 1, updated_at = now(),
         ${SCRUB_IF_TERMINAL('$1')}
       WHERE state = ANY($2::text[]) AND ${where}
       RETURNING id, command_type, reservation_id`,
      [to, Array.isArray(from) ? from : [from], ...params],
    );
    if (rows.length > 0 && TERMINAL_LIST.includes(to)) commandTerminal.add(rows.length, { state: to });
    return rows;
  }
  async function sweep(from: CommandState | CommandState[], to: CommandState, where: string, params: unknown[]): Promise<number> {
    return (await sweepRows(from, to, where, params)).length;
  }

  /** Optimistic state change used by outcomes. Returns the updated command or null on version mismatch. */
  async function updateState(id: string, to: CommandState, expectedVersion: number, now: string): Promise<StoredCommand | null> {
    const { rows } = await q.query<CommandRow>(
      `UPDATE operation.remote_command SET state = $2, row_version = row_version + 1, updated_at = $4::timestamptz,
         ${SCRUB_IF_TERMINAL('$2')}
       WHERE id = $1 AND row_version = $3 RETURNING ${COMMAND_COLUMNS}`,
      [id, to, expectedVersion, now],
    );
    if (!rows[0]) optimisticConflicts.add(1, { type: 'command' });
    else if (TERMINAL_LIST.includes(to)) commandTerminal.add(1, { state: to });
    return rows[0] ? toCommand(rows[0]) : null;
  }

  /** Completes one command via a conditional UPDATE (state still observable). */
  async function complete(id: string, matchedSessionId: string | null, now: string): Promise<boolean> {
    const { rows } = await q.query<{ dispatched_at: Date | null }>(
      `UPDATE operation.remote_command SET state = 'Completed', matched_session_id = COALESCE($2::uuid, matched_session_id),
         row_version = row_version + 1, updated_at = $3::timestamptz, dispatch_payload = '{}'::jsonb
       WHERE id = $1 AND state = ANY($4::text[]) RETURNING dispatched_at`,
      [id, matchedSessionId, now, OBSERVABLE_STATES],
    );
    if (!rows[0]) return false;
    commandTerminal.add(1, { state: 'Completed' });
    const dispatchedAt = rows[0].dispatched_at;
    if (dispatchedAt) commandDispatchToCompletion.record(Math.max(0, (new Date(now).getTime() - dispatchedAt.getTime()) / 1000));
    return true;
  }

  /**
   * ADR 0009 D10: a ReserveNow is sent only on a connection whose capability probe succeeded, and only if the station still
   * supports and enables reservations. Runs under the claim's station lock, before the claim UPDATE.
   * - `open`: go on to the claim. Also the answer for a command or reservation the UPDATE will refuse on its own conditions.
   * - `capability_pending`: no successful probe on this connection yet (or its answer was `Unknown`). Nothing changes.
   * - `not_claimable`: the probe says reservations are unsupported or disabled. Without any CALL the reservation becomes
   *   Rejected (`NotSupported`) and the command Failed, so neither is offered again.
   */
  async function gateReserveNow(
    commandId: string,
    reservationId: string,
    stationId: string,
    connectionId: string,
    now: string,
  ): Promise<'open' | 'capability_pending' | 'not_claimable'> {
    const cmd = await q.query<{ state: string; row_version: number; expires_at: Date }>(
      'SELECT state, row_version, expires_at FROM operation.remote_command WHERE id = $1',
      [commandId],
    );
    const c = cmd.rows[0];
    if (!c || c.state !== 'Queued' || c.expires_at.getTime() <= new Date(now).getTime()) return 'open';
    const rsv = await q.query<{ lifecycle: string; enforcement: string }>(
      'SELECT lifecycle, enforcement FROM operation.reservation WHERE id = $1',
      [reservationId],
    );
    if (rsv.rows[0]?.lifecycle !== 'Active' || rsv.rows[0].enforcement !== 'Pending') return 'open';
    const cap = await q.query<{ support: string; enabled: boolean | null; observed_connection_id: string | null }>(
      'SELECT support, enabled, observed_connection_id FROM station.reservation_capability WHERE station_id = $1',
      [stationId],
    );
    const k = cap.rows[0];
    if (!k || k.observed_connection_id !== connectionId || k.support === 'Unknown') return 'capability_pending';
    if (k.support === 'Supported' && k.enabled !== false) return 'open';
    await applyReservationOperationResult(q, { reservationId, operation: 'ReserveNow', outcome: 'Rejected', chargerStatus: 'NotSupported', now });
    await updateState(commandId, 'Failed', c.row_version, now);
    return 'not_claimable';
  }

  return {
    async insertCommand(command: NewCommand, now: string) {
      const { rows } = await q.query<CommandRow>(
        `INSERT INTO operation.remote_command
           (request_idempotency_key, station_id, command_type, connector_id, evse_id, session_id, remote_start_id,
            id_tag_hash, id_tag_hint, dispatch_payload, expires_at, created_at, updated_at, reservation_id)
         VALUES ($1, $2, $3, $4, $5, $6,
                 COALESCE($7::integer, CASE WHEN $3 = 'RemoteStart' THEN nextval('operation.remote_start_id_seq')::integer END),
                 $8, $9, $10, $11, $12::timestamptz, $12::timestamptz, $13::uuid)
         ON CONFLICT (request_idempotency_key) DO NOTHING
         RETURNING ${COMMAND_COLUMNS}`,
        [
          command.requestIdempotencyKey,
          command.stationId,
          command.commandType,
          command.connectorId,
          command.evseId,
          command.sessionId,
          command.remoteStartId,
          command.idTagHash,
          command.idTagHint,
          JSON.stringify(command.dispatchPayload),
          command.expiresAt,
          now,
          command.reservationId ?? null,
        ],
      );
      if (rows[0]) {
        const stored = toCommand(rows[0]);
        // Same transaction as the row. The payload carries no idTag (ADR 0008 D5a).
        await q.query(
          `INSERT INTO messaging.outbox_event (aggregate_type, aggregate_id, event_type, payload, traceparent)
           VALUES ('Command', $1, 'CommandRequested', $2, $3)`,
          [
            stored.id,
            JSON.stringify({
              commandId: stored.id,
              stationId: stored.stationId,
              commandType: stored.commandType,
              createdAt: stored.createdAt,
            }),
            // Lets the Coordinator's publish span link back to this request (ADR 0010).
            currentTraceparent(),
          ],
        );
        return { command: stored, created: true };
      }
      const existing = await selectByKey(command.requestIdempotencyKey);
      if (!existing) throw new Error('Command vanished after idempotent insert conflict');
      return { command: existing, created: false };
    },

    async lockAndFindLiveRemoteStart(stationId, idTagHash, now) {
      // Advisory lock instead of locking the station row: lockStation() stays unchanged (ADR 0002) and only creates for
      // the same station and tag serialize. Released at COMMIT/ROLLBACK, so the second create sees the first insert.
      await q.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`remote-start:${stationId}:${idTagHash}`]);
      const { rows } = await q.query<CommandRow>(
        `SELECT ${COMMAND_COLUMNS} FROM operation.remote_command
         WHERE station_id = $1 AND command_type = 'RemoteStart' AND id_tag_hash = $2 AND state = ANY($3::text[])
           AND NOT (state = 'Queued' AND expires_at <= $4::timestamptz)
         ORDER BY created_at, id LIMIT 1`,
        [stationId, idTagHash, LIVE_STATES, now],
      );
      return rows[0] ? toCommand(rows[0]) : null;
    },
    findById: selectCommand,

    findByIdempotencyKey: selectByKey,

    async list(filter, limit) {
      const { rows } = await q.query<CommandRow>(
        `SELECT ${COMMAND_COLUMNS} FROM operation.remote_command
         WHERE ($1::text IS NULL OR station_id = $1) AND ($2::text IS NULL OR state = $2)
         ORDER BY created_at DESC, id DESC LIMIT $3`,
        [filter.stationId ?? null, filter.state ?? null, limit],
      );
      return rows.map(toCommand);
    },

    async listQueuedForStation(stationId, now) {
      const { rows } = await q.query<CommandRow>(
        `SELECT ${COMMAND_COLUMNS} FROM operation.remote_command
         WHERE station_id = $1 AND state = 'Queued' AND expires_at > $2::timestamptz ORDER BY created_at, id`,
        [stationId, now],
      );
      return rows.map(toCommand);
    },

    async attemptsOf(commandId) {
      const { rows } = await q.query<AttemptRow>(
        `SELECT ${ATTEMPT_COLUMNS} FROM operation.command_attempt WHERE command_id = $1 ORDER BY claimed_at, id`,
        [commandId],
      );
      return rows.map(toAttempt);
    },

    async claim(commandId: string, input: ClaimInput, now: string): Promise<ClaimResult> {
      const target = await q.query<{ station_id: string; command_type: string; reservation_id: string | null }>(
        'SELECT station_id, command_type, reservation_id FROM operation.remote_command WHERE id = $1',
        [commandId],
      );
      if (!target.rows[0]) return { kind: 'not_claimable' };
      // Shared lock: an epoch bump (UPDATE) waits for this transaction and the reverse. lockStation() is not used.
      const station = await q.query<{ connection_epoch: string; connected_connection_id: string | null }>(
        'SELECT connection_epoch, connected_connection_id FROM station.station WHERE station_id = $1 FOR SHARE',
        [target.rows[0].station_id],
      );
      const s = station.rows[0];
      if (!s || Number(s.connection_epoch) !== input.connectionEpoch || s.connected_connection_id !== input.connectionId) {
        return { kind: 'fenced' };
      }
      if (target.rows[0].command_type === 'ReserveNow' && target.rows[0].reservation_id) {
        const gate = await gateReserveNow(commandId, target.rows[0].reservation_id, target.rows[0].station_id, input.connectionId, now);
        if (gate !== 'open') return { kind: gate };
      }
      // The raw idTag leaves Control exactly once, in this response (ADR 0008 D5a, review finding 1). The same
      // statement reads the payload (`prev`, the row as it was before the UPDATE) and replaces it with '{}', so no
      // later state keeps the tag. The command is never resent, so Control does not need it again.
      const { rows } = await q.query<CommandRow & { claimed_payload: Record<string, unknown> }>(
        `UPDATE operation.remote_command AS c SET state = $4, dispatched_at = $2::timestamptz, row_version = c.row_version + 1,
           updated_at = $2::timestamptz, dispatch_payload = '{}'::jsonb
         FROM operation.remote_command AS prev
         WHERE c.id = $1 AND prev.id = c.id AND c.state = $3 AND c.expires_at > $2::timestamptz
           AND (c.reservation_id IS NULL OR EXISTS (
             -- ReserveNow is never sent for a reservation that is no longer Active and Pending; CancelReservation never for an Active one.
             SELECT 1 FROM operation.reservation r WHERE r.id = c.reservation_id
               AND ((c.command_type = 'ReserveNow' AND r.lifecycle = 'Active' AND r.enforcement = 'Pending')
                 OR (c.command_type = 'CancelReservation' AND r.lifecycle IN ('Cancelled', 'Expired')))))
         RETURNING ${COMMAND_COLUMNS.replace(/\b([a-z_]+)\b/g, 'c.$1')}, prev.dispatch_payload AS claimed_payload`,
        [commandId, now, 'Queued', applyClaim('Queued')],
      );
      if (!rows[0]) return { kind: 'not_claimable' };
      const attempt = await q.query<{ id: string }>(
        `INSERT INTO operation.command_attempt
           (command_id, connection_id, connection_epoch, gateway_instance_id, ocpp_message_id, claimed_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz) RETURNING id`,
        [commandId, input.connectionId, input.connectionEpoch, input.gatewayInstanceId, input.ocppMessageId, now],
      );
      // What the gateway needs to send a reservation operation. It leaves Control only in this response (ADR 0009 D8).
      let reservation = null;
      if (rows[0].reservation_id) {
        const r = await q.query<{ wire_reservation_id: number; driver_group_token: string; expires_at: Date }>(
          'SELECT wire_reservation_id, driver_group_token, expires_at FROM operation.reservation WHERE id = $1',
          [rows[0].reservation_id],
        );
        const row = r.rows[0];
        if (!row) throw new Error('Reservation vanished while its command was claimed');
        reservation = { wireReservationId: row.wire_reservation_id, driverGroupToken: row.driver_group_token, expiresAt: row.expires_at.toISOString() };
      }
      return {
        kind: 'claimed',
        command: toCommand(rows[0]),
        attemptId: attempt.rows[0]!.id,
        dispatchPayload: rows[0].claimed_payload,
        reservation,
      };
    },

    async applyOutcome(input: OutcomeInput): Promise<OutcomeResult> {
      const none: OutcomeResult = { command: null, previousState: null, stateChanged: false, attemptUpdated: false };
      const existing = await q.query<{ outcome: string | null }>(
        'SELECT outcome FROM operation.command_attempt WHERE id = $1 AND command_id = $2',
        [input.attemptId, input.commandId],
      );
      if (!existing.rows[0]) return none;
      const recorded = await q.query(
        `UPDATE operation.command_attempt SET outcome = $3, response_payload = $4::jsonb, responded_at = $5::timestamptz
         WHERE id = $1 AND command_id = $2 AND outcome IS NULL`,
        [
          input.attemptId,
          input.commandId,
          input.outcome,
          input.responsePayload === null ? null : JSON.stringify(input.responsePayload),
          input.respondedAt,
        ],
      );
      const attemptUpdated = (recorded.rowCount ?? 0) > 0;
      for (let i = 0; i < MAX_VERSION_RETRIES; i++) {
        const current = await selectCommand(input.commandId);
        if (!current) return none;
        if (!attemptUpdated) return { command: current, previousState: current.state, stateChanged: false, attemptUpdated };
        // A reservation operation ends on the charger's answer (ADR 0009 D12); a remote command waits for an observation.
        const next = current.reservationId ? applyReservationOutcome(current.state, input.outcome) : applyOutcome(current.state, input.outcome);
        if (next === NO_CHANGE) {
          return { command: current, previousState: current.state, stateChanged: false, attemptUpdated };
        }
        const updated = await updateState(current.id, next, current.rowVersion, input.respondedAt);
        if (updated) return { command: updated, previousState: current.state, stateChanged: true, attemptUpdated };
      }
      throw new Error(`Command ${input.commandId} changed concurrently too often (row_version)`);
    },

    async setState(commandId, to, expectedRowVersion, now) {
      return (await updateState(commandId, to, expectedRowVersion, now)) !== null;
    },

    async markSent(attemptId, sentAt) {
      try {
        const { rowCount } = await q.query(
          'UPDATE operation.command_attempt SET sent_at = $2::timestamptz WHERE id = $1 AND sent_at IS NULL',
          [attemptId, sentAt],
        );
        return (rowCount ?? 0) > 0;
      } catch (err) {
        // command_attempt_one_sent: another attempt of this command was already sent.
        if ((err as { code?: string }).code === '23505') return false;
        throw err;
      }
    },

    expireQueued(ctx: SweepContext) {
      return sweep('Queued', applyExpiry('Queued') as CommandState, 'expires_at <= $3::timestamptz', [ctx.now]);
    },

    async markStaleDispatched(ctx: SweepContext) {
      const rows = await sweepRows(
        'Dispatched',
        applyStaleDispatch('Dispatched') as CommandState,
        "dispatched_at <= $3::timestamptz - $4::double precision * interval '1 millisecond'",
        [ctx.now, ctx.staleDispatchThresholdMs],
      );
      // A reservation operation that was claimed but never answered may have reached the charger: its reservation is
      // Unknown, not Pending (ADR 0009 D12). The word `Timeout` stands for "no answer"; the gateway reported nothing.
      for (const r of rows) {
        if (r.reservation_id && (r.command_type === 'ReserveNow' || r.command_type === 'CancelReservation')) {
          await applyReservationOperationResult(q, { reservationId: r.reservation_id, operation: r.command_type, outcome: 'Timeout', now: ctx.now });
        }
      }
      return rows.length;
    },

    /** Acknowledged or Indeterminate past `dispatched_at + matchWindow` -> Failed (ADR 0008; review findings 1 and 9). Remote commands only. */
    failUnmatchedAfterWindow(ctx: SweepContext) {
      return sweep(
        ['Acknowledged', 'Indeterminate'],
        applyMatchWindowElapsed('Acknowledged') as CommandState,
        // Reservation operations are excluded: they have no observation to wait for. An ambiguous one stays Indeterminate
        // until the charger's late answer settles it, or the reservation expires (ADR 0009 D12).
        "reservation_id IS NULL AND dispatched_at + $4::double precision * interval '1 millisecond' < $3::timestamptz",
        [ctx.now, ctx.matchWindowMs],
      );
    },

    /**
     * SQL prefilter by station, type, observable states and `dispatched_at >= observedAt - matchWindow` (bounds the scan;
     * the existing index remote_command_station_state on (station_id, state, created_at) serves the station and state filters, so no new index); the final decision is the domain predicate.
     * One observation completes at most one command (the oldest match): one session satisfies one start.
     */
    async matchStartObservation(obs: StartObservation, matchWindowMs: number, now: string) {
      const { rows } = await q.query<CommandRow>(
        `SELECT ${COMMAND_COLUMNS} FROM operation.remote_command
         WHERE station_id = $1 AND command_type = 'RemoteStart' AND state = ANY($2::text[])
           AND dispatched_at IS NOT NULL AND id_tag_hash IS NOT NULL
           AND dispatched_at >= $3::timestamptz - $4::double precision * interval '1 millisecond'
         ORDER BY dispatched_at, id`,
        [obs.stationId, OBSERVABLE_STATES, obs.observedAt, matchWindowMs],
      );
      for (const row of rows) {
        const c = toCommand(row);
        const matches = matchesRemoteStart({
          protocol: obs.protocol,
          command: { idTagHash: c.idTagHash!, connectorId: c.connectorId, evseId: c.evseId, remoteStartId: c.remoteStartId },
          observation: {
            idTagHash: obs.idTagHash,
            connectorId: obs.connectorId,
            evseId: obs.evseId,
            remoteStartId: obs.remoteStartId,
            observedAt: obs.observedAt,
          },
          dispatchedAt: c.dispatchedAt!,
          matchWindowMs,
        });
        if (matches && applyObservation(c.state) !== NO_CHANGE && (await complete(c.id, obs.sessionId, now))) {
          return [c.id];
        }
      }
      return [];
    },

    async matchStopObservation(obs: StopObservation, now: string) {
      const { rows } = await q.query<CommandRow>(
        `SELECT ${COMMAND_COLUMNS} FROM operation.remote_command
         WHERE station_id = $1 AND command_type = 'RemoteStop' AND session_id = $2 AND state = ANY($3::text[])
         ORDER BY created_at, id`,
        [obs.stationId, obs.endedSessionId, OBSERVABLE_STATES],
      );
      const done: string[] = [];
      for (const row of rows) {
        if (row.session_id && matchesRemoteStopCompletion(row.session_id, obs.endedSessionId) && (await complete(row.id, null, now))) {
          done.push(row.id);
        }
      }
      return done;
    },

    async scrubPayload(commandId) {
      const { rowCount } = await q.query(
        `UPDATE operation.remote_command SET dispatch_payload = '{}'::jsonb
         WHERE id = $1 AND state = ANY($2::text[]) AND dispatch_payload <> '{}'::jsonb`,
        [commandId, TERMINAL_LIST],
      );
      return (rowCount ?? 0) > 0;
    },
  };
}

/**
 * Command matching on the caller's own connection, so a session change and the command it completes commit or
 * roll back together (ADR 0008 D5). Used by the session repositories.
 */
export function commandObservations(q: Queryable): CommandObservations {
  const tx = commandTx(q);
  return {
    async observeSessionStarted(o, matchWindowMs, now) {
      await tx.matchStartObservation(o, matchWindowMs, now);
    },
    async observeSessionEnded(o, now) {
      await tx.matchStopObservation({ stationId: o.stationId, endedSessionId: o.sessionId }, now);
    },
  };
}

/** PostgreSQL implementation of the command port. */
export class PgCommandRepository implements CommandRepository {
  constructor(private readonly pool: Pool) {}
  withTransaction<T>(work: (tx: CommandTx) => Promise<T>): Promise<T> {
    return withTransaction(this.pool, (q) => work(commandTx(q)));
  }
}
