/**
 * Reservation capability probe for OCPP 2.0.1 (ADR 0009 D9): `GetVariables` for `ReservationCtrlr`. Pure: it builds the
 * request and turns the response into a verdict. It never returns free text from the station, only fixed words.
 */
import type { ReservationObservation } from '@csms/contracts';
import { parseGetVariablesResponse, validateGetVariablesRequest, type GetVariableResult201 } from './validation.js';

export const RESERVATION_PROBE_ACTION = 'GetVariables';
export const RESERVATION_COMPONENT = 'ReservationCtrlr';
export const AVAILABLE_VARIABLE = 'Available';
export const ENABLED_VARIABLE = 'Enabled';
/**
 * The variable that says reservations need not name an EVSE. **Unverified** (ADR 0009 open protocol verification, item 1):
 * the name could not be confirmed from public sources. Until it is verified, a station that does not answer it is Unknown,
 * never Supported, so no station-level reservation is dispatched on a guess.
 */
export const NON_EVSE_SPECIFIC_VARIABLE = 'NonEvseSpecific';

const VARIABLES = [AVAILABLE_VARIABLE, ENABLED_VARIABLE, NON_EVSE_SPECIFIC_VARIABLE] as const;

/** Payload of the probe CALL, schema-checked. Throws OutboundPayloadError. */
export function toReservationProbeRequest(): { getVariableData: Array<{ attributeType: 'Actual'; component: { name: string }; variable: { name: string } }> } {
  const payload = {
    getVariableData: VARIABLES.map((name) => ({ attributeType: 'Actual' as const, component: { name: RESERVATION_COMPONENT }, variable: { name } })),
  };
  validateGetVariablesRequest(payload);
  return payload;
}

export type ReservationProbeParse = { ok: true; observation: ReservationObservation } | { ok: false; reason: string };

/** What one variable told us, in fixed words. */
type Reading = 'true' | 'false' | 'unknown_component' | 'unreadable';

/** Names are case-insensitive. Only the plain component and variable we asked for count (no EVSE, no instance). */
function readVariable(results: readonly GetVariableResult201[], name: string): Reading {
  const r = results.find(
    (x) =>
      x.component.name.toLowerCase() === RESERVATION_COMPONENT.toLowerCase() &&
      x.component.instance === undefined &&
      x.component.evse === undefined &&
      x.variable.name.toLowerCase() === name.toLowerCase() &&
      x.variable.instance === undefined &&
      (x.attributeType === undefined || x.attributeType === 'Actual'),
  );
  if (!r) return 'unreadable';
  if (r.attributeStatus === 'UnknownComponent') return 'unknown_component';
  if (r.attributeStatus !== 'Accepted') return 'unreadable';
  const v = r.attributeValue?.trim().toLowerCase();
  return v === 'true' || v === 'false' ? v : 'unreadable';
}

/**
 * The verdict:
 * - Unsupported when the station has no `ReservationCtrlr`, or `Available` is false, or `NonEvseSpecific` is false.
 * - Supported when all three are readable and true or false as required. `enabled` carries `Enabled`, so a supported but
 *   disabled controller is not collapsed into Unsupported.
 * - Unknown otherwise (a rejected or missing variable, an unusable value). Unknown blocks dispatch.
 */
export function parseReservationProbeResponse(payload: unknown): ReservationProbeParse {
  const parsed = parseGetVariablesResponse(payload);
  if (!parsed.ok) return parsed;
  const available = readVariable(parsed.results, AVAILABLE_VARIABLE);
  const enabled = readVariable(parsed.results, ENABLED_VARIABLE);
  const nonEvse = readVariable(parsed.results, NON_EVSE_SPECIFIC_VARIABLE);

  const readings = [available, enabled, nonEvse];
  const unsupported = readings.includes('unknown_component') || available === 'false' || nonEvse === 'false';
  const support = unsupported ? 'Unsupported' : readings.includes('unreadable') ? 'Unknown' : 'Supported';
  return {
    ok: true,
    observation: {
      support,
      enabled: enabled === 'true' ? true : enabled === 'false' ? false : null,
      evidence: { available, enabled, nonEvseSpecific: nonEvse },
    },
  };
}
