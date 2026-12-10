import type { CommandOutcomeKind, ReservationChargerStatus } from '@csms/contracts';
import {
  applyCancelResult,
  applyReserveResult,
  NO_CHANGE,
  RESERVE_REFUSALS,
  type CallResult,
  type ReservationEnforcement,
  type ReservationLifecycle,
} from '@csms/domain-reservations';
import type { Queryable } from './db.js';

const MAX_VERSION_RETRIES = 5;

export type ReservationOperation = 'ReserveNow' | 'CancelReservation';

/** The state machine sees four kinds of answer (packages/domain/reservations/src/state.ts). */
function toCallResult(outcome: CommandOutcomeKind): CallResult {
  switch (outcome) {
    case 'Accepted':
      return 'Accepted';
    case 'Rejected':
      return 'Refused';
    case 'CallError':
      return 'CallError';
    case 'Timeout':
    case 'ConnectionLost':
    case 'InvalidResponse':
      return 'Ambiguous';
  }
}

/**
 * The charger's answer as a fixed word. A refusal keeps the station's own status (Faulted, Occupied, Rejected,
 * Unavailable) but only if it is one of those words: anything else is stored as plain `Rejected`, never as text.
 */
export function chargerStatusOf(outcome: CommandOutcomeKind, detail: string | null | undefined): ReservationChargerStatus {
  if (outcome === 'Rejected') return (RESERVE_REFUSALS as readonly string[]).includes(detail ?? '') ? (detail as ReservationChargerStatus) : 'Rejected';
  return outcome;
}

interface Row {
  lifecycle: ReservationLifecycle;
  enforcement: ReservationEnforcement;
  row_version: number;
}

/**
 * Applies one ReserveNow or CancelReservation answer to its reservation, on the caller's connection and so in the
 * caller's transaction (ADR 0009 D11, D12).
 *
 * The rules are the domain's. A late or repeated answer that the domain ignores changes nothing, including the
 * last charger status, so a late "Timeout" cannot overwrite an earlier "Accepted". Optimistic row version (rule L2):
 * if the reservation changed in between, it is read again and the rule re-applied.
 * Returns true when the reservation changed.
 */
export async function applyReservationOperationResult(
  q: Queryable,
  input: {
    reservationId: string;
    operation: ReservationOperation;
    outcome: CommandOutcomeKind;
    detail?: string | null;
    /** Overrides the word derived from the outcome. Only for a decision made without a CALL (`NotSupported`). */
    chargerStatus?: ReservationChargerStatus;
    now: string;
  },
): Promise<boolean> {
  const result = toCallResult(input.outcome);
  for (let i = 0; i < MAX_VERSION_RETRIES; i++) {
    const { rows } = await q.query<Row>('SELECT lifecycle, enforcement, row_version FROM operation.reservation WHERE id = $1', [input.reservationId]);
    const current = rows[0];
    if (!current) return false;
    const state = { lifecycle: current.lifecycle, enforcement: current.enforcement };
    const next = input.operation === 'ReserveNow' ? applyReserveResult(state, result) : applyCancelResult(state, result);
    if (next === NO_CHANGE) return false;
    const updated = await q.query(
      `UPDATE operation.reservation
          SET lifecycle = $2, enforcement = $3, last_charger_status = $4, row_version = row_version + 1, updated_at = $6::timestamptz
        WHERE id = $1 AND row_version = $5`,
      [input.reservationId, next.lifecycle, next.enforcement, input.chargerStatus ?? chargerStatusOf(input.outcome, input.detail), current.row_version, input.now],
    );
    if ((updated.rowCount ?? 0) > 0) return true;
  }
  throw new Error(`Reservation ${input.reservationId} changed concurrently too often (row_version)`);
}
