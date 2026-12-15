import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const base = {
  DATABASE_URL: 'postgres://x',
  INTERNAL_API_TOKEN: 'a',
  OPERATOR_API_TOKEN: 'b',
  IDTAG_PEPPER: 'p'.repeat(32),
};

describe('loadConfig IDTAG_PEPPER', () => {
  it('accepts a pepper of 32 bytes', () => {
    expect(loadConfig(base).idTagPepper).toBe(base.IDTAG_PEPPER);
  });
  it('requires the pepper', () => {
    expect(() => loadConfig({ ...base, IDTAG_PEPPER: '' })).toThrow(/IDTAG_PEPPER/);
  });
  it('refuses a pepper shorter than 32 bytes', () => {
    expect(() => loadConfig({ ...base, IDTAG_PEPPER: 'p'.repeat(31) })).toThrow(/at least 32 bytes/);
  });
});

describe('loadConfig command timings (ADR 0008)', () => {
  it('uses the ADR defaults', () => {
    expect(loadConfig(base).commandTimings).toMatchObject({
      ttlDefaultSeconds: 120, responseTimeoutMs: 30_000, matchWindowMs: 120_000, staleDispatchThresholdMs: 60_000,
    });
  });
  it('reads overrides and derives the stale threshold from the response timeout', () => {
    const t = loadConfig({ ...base, COMMAND_TTL_DEFAULT_SECONDS: '60', COMMAND_RESPONSE_TIMEOUT_MS: '10000', COMMAND_MATCH_WINDOW_MS: '5000' }).commandTimings;
    expect([t.ttlDefaultSeconds, t.matchWindowMs, t.staleDispatchThresholdMs]).toEqual([60, 5000, 40_000]);
    expect(loadConfig({ ...base, COMMAND_STALE_DISPATCH_MS: '99' }).commandTimings.staleDispatchThresholdMs).toBe(99);
  });
  it('rejects a default TTL outside the operator range and non-integers', () => {
    expect(() => loadConfig({ ...base, COMMAND_TTL_DEFAULT_SECONDS: '10' })).toThrow(/COMMAND_TTL_DEFAULT_SECONDS/);
    expect(() => loadConfig({ ...base, COMMAND_MATCH_WINDOW_MS: 'x' })).toThrow(/COMMAND_MATCH_WINDOW_MS/);
  });
});

describe('loadConfig reservations (ADR 0009 D15, D16)', () => {
  it('is off by default, with the default expiry bounds', () => {
    expect(loadConfig(base)).toMatchObject({ reservationsEnabled: false, reservationExpiryMinSeconds: 300, reservationExpiryMaxSeconds: 86_400 });
  });
  it('reads the flag and the bounds', () => {
    expect(loadConfig({ ...base, RESERVATIONS_ENABLED: 'true', RESERVATION_EXPIRY_MIN_SECONDS: '60', RESERVATION_EXPIRY_MAX_SECONDS: '7200' })).toMatchObject({
      reservationsEnabled: true, reservationExpiryMinSeconds: 60, reservationExpiryMaxSeconds: 7200,
    });
    expect(loadConfig({ ...base, RESERVATIONS_ENABLED: 'false' }).reservationsEnabled).toBe(false);
    expect(loadConfig({ ...base, RESERVATIONS_ENABLED: '' }).reservationsEnabled).toBe(false);
  });
  it('refuses anything but true or false, bounds that are not positive integers, and a minimum above the maximum', () => {
    for (const v of ['1', 'yes', 'TRUE', 'on']) expect(() => loadConfig({ ...base, RESERVATIONS_ENABLED: v })).toThrow(/RESERVATIONS_ENABLED must be true or false/);
    expect(() => loadConfig({ ...base, RESERVATION_EXPIRY_MIN_SECONDS: '0' })).toThrow(/RESERVATION_EXPIRY_MIN_SECONDS/);
    expect(() => loadConfig({ ...base, RESERVATION_EXPIRY_MAX_SECONDS: 'x' })).toThrow(/RESERVATION_EXPIRY_MAX_SECONDS/);
    expect(() => loadConfig({ ...base, RESERVATION_EXPIRY_MIN_SECONDS: '600', RESERVATION_EXPIRY_MAX_SECONDS: '300' })).toThrow(/must not be greater/);
    expect(loadConfig({ ...base, RESERVATION_EXPIRY_MIN_SECONDS: '300', RESERVATION_EXPIRY_MAX_SECONDS: '300' }).reservationExpiryMaxSeconds).toBe(300);
  });
});

describe('loadConfig incident thresholds (ADR 0010 D8)', () => {
  it('uses the documented defaults: offline 15 min, stale session 6 h, sequence gap grace 10 min, unknown reservation 15 min', () => {
    expect(loadConfig(base).incidentThresholds).toEqual({
      stationOfflineSeconds: 900,
      sessionStaleSeconds: 21_600,
      sequenceGapGraceSeconds: 600,
      reservationUnknownSeconds: 900,
    });
  });
  it('reads overrides', () => {
    expect(
      loadConfig({ ...base, INCIDENT_STATION_OFFLINE_SECONDS: '60', INCIDENT_SESSION_STALE_SECONDS: '120', INCIDENT_SEQUENCE_GAP_GRACE_SECONDS: '30', INCIDENT_RESERVATION_UNKNOWN_SECONDS: '45' }).incidentThresholds,
    ).toEqual({ stationOfflineSeconds: 60, sessionStaleSeconds: 120, sequenceGapGraceSeconds: 30, reservationUnknownSeconds: 45 });
  });
  it.each(['INCIDENT_STATION_OFFLINE_SECONDS', 'INCIDENT_SESSION_STALE_SECONDS', 'INCIDENT_SEQUENCE_GAP_GRACE_SECONDS', 'INCIDENT_RESERVATION_UNKNOWN_SECONDS'])(
    'rejects a zero or non-numeric %s',
    (key) => {
      expect(() => loadConfig({ ...base, [key]: '0' })).toThrow(key);
      expect(() => loadConfig({ ...base, [key]: 'soon' })).toThrow(key);
    },
  );
});
