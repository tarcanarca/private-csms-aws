/**
 * Reservation capability probe for OCPP 1.6 (ADR 0009 D9): `GetConfiguration` for the feature profiles and for connector 0
 * reservations. Pure: it builds the request and turns the response into a verdict. It never sees or returns free text from
 * the station, only fixed words.
 */
import type { ReservationObservation } from '@csms/contracts';
import { parseGetConfigurationResponse, validateGetConfigurationRequest } from './validation.js';

export const RESERVATION_PROBE_ACTION = 'GetConfiguration';
export const SUPPORTED_FEATURE_PROFILES_KEY = 'SupportedFeatureProfiles';
export const RESERVE_CONNECTOR_ZERO_KEY = 'ReserveConnectorZeroSupported';
export const RESERVATION_PROFILE = 'Reservation';

/** Payload of the probe CALL, schema-checked. Throws OutboundPayloadError. */
export function toReservationProbeRequest(): { key: string[] } {
  const payload = { key: [SUPPORTED_FEATURE_PROFILES_KEY, RESERVE_CONNECTOR_ZERO_KEY] };
  validateGetConfigurationRequest(payload);
  return payload;
}

export type ReservationProbeParse = { ok: true; observation: ReservationObservation } | { ok: false; reason: string };

type Reading = { kind: 'value'; value: string } | { kind: 'absent' } | { kind: 'unreadable' };

/** Configuration keys are case-insensitive in OCPP 1.6. */
function read(response: { configurationKey?: Array<{ key: string; value?: string }>; unknownKey?: string[] }, key: string): Reading {
  const wanted = key.toLowerCase();
  const found = response.configurationKey?.find((k) => k.key.toLowerCase() === wanted);
  if (found) return found.value === undefined ? { kind: 'unreadable' } : { kind: 'value', value: found.value };
  // The station says it does not have the key. That is an answer, not a failure to read.
  if (response.unknownKey?.some((k) => k.toLowerCase() === wanted)) return { kind: 'absent' };
  return { kind: 'unreadable' };
}

/**
 * The verdict:
 * - `Reservation` missing from `SupportedFeatureProfiles` means Unsupported, and an unreadable profile list means Unknown.
 * - With the profile, `ReserveConnectorZeroSupported` true means Supported. False, or a key the station does not have,
 *   means Unsupported (station-level reservations use connector 0). An unreadable value means Unknown.
 * `enabled` is always null: 1.6 has no such flag.
 */
export function parseReservationProbeResponse(payload: unknown): ReservationProbeParse {
  const parsed = parseGetConfigurationResponse(payload);
  if (!parsed.ok) return parsed;
  const profiles = read(parsed.response, SUPPORTED_FEATURE_PROFILES_KEY);
  const connectorZero = read(parsed.response, RESERVE_CONNECTOR_ZERO_KEY);

  const profile =
    profiles.kind !== 'value'
      ? 'unreadable'
      : profiles.value.split(',').some((p) => p.trim().toLowerCase() === RESERVATION_PROFILE.toLowerCase())
        ? 'listed'
        : 'not_listed';
  const zero =
    connectorZero.kind === 'absent'
      ? 'absent'
      : connectorZero.kind === 'value' && /^(true|false)$/i.test(connectorZero.value.trim())
        ? connectorZero.value.trim().toLowerCase()
        : 'unreadable';

  const support =
    profile === 'not_listed' ? 'Unsupported' : profile === 'unreadable' ? 'Unknown' : zero === 'true' ? 'Supported' : zero === 'unreadable' ? 'Unknown' : 'Unsupported';
  return { ok: true, observation: { support, enabled: null, evidence: { reservationProfile: profile, connectorZero: zero } } };
}
