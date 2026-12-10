import { isTerminal } from '@csms/domain-commands';
import type {
  ActiveOrCompletedSession,
  ConnectorStatusUpdate,
  InboundEventRepository,
  InboundTx,
  InboxClaim,
  MeterSample,
  SessionState,
  SessionStop,
} from '@csms/domain-sessions';
import { commandTx } from './command-repository.js';
import { withTransaction, type Pool, type Queryable } from './db.js';
import { insertMeterSamples } from './meter-samples.js';
import { appendOutbox } from './session-repository.js';
import { applyReservationOperationResult } from './reservation-outcome.js';
import { transactionEventTx } from './transaction-event-repository.js';

function inboundTx(q: Queryable): InboundTx {
  return {
    ...transactionEventTx(q),
    async applyCommandOutcome(input) {
      const commands = commandTx(q);
      const r = await commands.applyOutcome(input);
      // The repository scrubs on every terminal transition; this covers an outcome arriving at an already terminal command.
      if (r.command && isTerminal(r.command.state)) await commands.scrubPayload(r.command.id);
      // A reservation operation also settles its reservation, in this transaction, and only the first time this attempt is
      // answered: a duplicate or late delivery is evidence on the attempt and never touches the reservation (ADR 0009 D11, D12).
      const operation = r.command?.commandType;
      if (r.command?.reservationId && r.attemptUpdated && (operation === 'ReserveNow' || operation === 'CancelReservation')) {
        const detail = input.responsePayload?.['detail'];
        await applyReservationOperationResult(q, {
          reservationId: r.command.reservationId,
          operation,
          outcome: input.outcome,
          detail: typeof detail === 'string' ? detail : null,
          now: input.respondedAt,
        });
      }
      return { found: r.command !== null, attemptUpdated: r.attemptUpdated };
    },
    async applyEvseConnectorStatus(u) {
      const { rowCount } = await q.query(
        `INSERT INTO station.evse_connector (station_id, evse_id, connector_id, status, status_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (station_id, evse_id, connector_id) DO UPDATE SET
           status = EXCLUDED.status, status_at = EXCLUDED.status_at, updated_at = now()
         WHERE station.evse_connector.status_at IS NULL OR station.evse_connector.status_at < EXCLUDED.status_at`,
        [u.stationId, u.evseId, u.connectorId, u.status, u.statusAt],
      );
      return rowCount === 1;
    },
    async claimInbox(key, eventType, hash): Promise<InboxClaim> {
      const ins = await q.query(
        `INSERT INTO messaging.inbox (idempotency_key, event_type, payload_hash) VALUES ($1, $2, $3)
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [key, eventType, hash],
      );
      if (ins.rowCount === 1) return { claimed: true };
      const { rows } = await q.query<{ payload_hash: string; outcome: string | null }>(
        'SELECT payload_hash, outcome FROM messaging.inbox WHERE idempotency_key = $1',
        [key],
      );
      return { claimed: false, payloadHash: rows[0]!.payload_hash, outcome: rows[0]!.outcome };
    },

    async setInboxOutcome(key, outcome) {
      await q.query('UPDATE messaging.inbox SET outcome = $2 WHERE idempotency_key = $1', [key, outcome]);
    },

    async applyConnectorStatus(u: ConnectorStatusUpdate) {
      const { rowCount } = await q.query(
        `INSERT INTO station.connector
           (station_id, connector_id, status, error_code, info, vendor_id, vendor_error_code, status_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (station_id, connector_id) DO UPDATE SET
           status = EXCLUDED.status, error_code = EXCLUDED.error_code, info = EXCLUDED.info,
           vendor_id = EXCLUDED.vendor_id, vendor_error_code = EXCLUDED.vendor_error_code,
           status_at = EXCLUDED.status_at, updated_at = now()
         WHERE station.connector.status_at IS NULL OR station.connector.status_at < EXCLUDED.status_at`,
        [u.stationId, u.connectorId, u.status, u.errorCode, u.info, u.vendorId, u.vendorErrorCode, u.statusAt],
      );
      return rowCount === 1;
    },

    async findSession(stationId, transactionId): Promise<ActiveOrCompletedSession | null> {
      const { rows } = await q.query<{
        id: string;
        transaction_id: number;
        station_id: string;
        connector_id: number;
        meter_start_wh: string;
        state: SessionState;
        row_version: number;
        stopped_at: Date | null;
        meter_stop_wh: string | null;
        stop_reason: string | null;
      }>(
        `SELECT id, transaction_id, station_id, connector_id, meter_start_wh, state, row_version,
                stopped_at, meter_stop_wh, stop_reason
           FROM session.charging_session WHERE station_id = $1 AND transaction_id = $2`,
        [stationId, transactionId],
      );
      const r = rows[0];
      if (!r) return null;
      return {
        id: r.id,
        transactionId: r.transaction_id,
        stationId: r.station_id,
        connectorId: r.connector_id,
        meterStartWh: Number(r.meter_start_wh),
        state: r.state,
        rowVersion: r.row_version,
        stop:
          r.stopped_at && r.meter_stop_wh !== null
            ? { stoppedAt: r.stopped_at.toISOString(), meterStopWh: Number(r.meter_stop_wh), reason: r.stop_reason }
            : null,
      };
    },

    insertMeterSamples: (sessionId: string, samples: readonly MeterSample[]) => insertMeterSamples(q, sessionId, samples),

    async completeSession(id, expectedVersion, stop: SessionStop) {
      const { rowCount } = await q.query(
        `UPDATE session.charging_session
            SET state = 'Completed', stopped_at = $3, meter_stop_wh = $4, stop_reason = $5,
                row_version = row_version + 1, updated_at = now()
          WHERE id = $1 AND row_version = $2 AND state = 'Active'`,
        [id, expectedVersion, stop.stoppedAt, stop.meterStopWh, stop.reason],
      );
      return rowCount === 1;
    },

    appendOutbox: (e) => appendOutbox(q, e),
  };
}

export class PgInboundEventRepository implements InboundEventRepository {
  constructor(private readonly pool: Pool) {}

  withTransaction<T>(work: (tx: InboundTx) => Promise<T>): Promise<T> {
    return withTransaction(this.pool, (q) => work(inboundTx(q)));
  }
}
