import { describe, expect, it } from 'vitest';
import { parseReservationProbeResponse, toReservationProbeRequest } from './capability.js';

const key = (k: string, value?: string) => ({ key: k, readonly: false, ...(value !== undefined && { value }) });
const verdict = (payload: unknown) => {
  const r = parseReservationProbeResponse(payload);
  if (!r.ok) throw new Error(`not ok: ${r.reason}`);
  return r.observation;
};

describe('1.6 reservation probe request', () => {
  it('asks for the feature profiles and the connector 0 flag, and nothing else', () => {
    expect(toReservationProbeRequest()).toEqual({ key: ['SupportedFeatureProfiles', 'ReserveConnectorZeroSupported'] });
  });
});

describe('1.6 reservation probe verdict (ADR 0009 D9)', () => {
  it('is Supported with the Reservation profile and connector 0 reservations', () => {
    expect(verdict({ configurationKey: [key('SupportedFeatureProfiles', 'Core,Reservation,SmartCharging'), key('ReserveConnectorZeroSupported', 'true')] })).toEqual({
      support: 'Supported', enabled: null, evidence: { reservationProfile: 'listed', connectorZero: 'true' },
    });
  });
  it('reads the profile list and the keys case-insensitively and ignores spaces', () => {
    const o = verdict({ configurationKey: [key('supportedfeatureprofiles', 'Core, reservation ,LocalAuthListManagement'), key('RESERVECONNECTORZEROSUPPORTED', ' TRUE ')] });
    expect(o.support).toBe('Supported');
  });
  it('is Unsupported without the Reservation profile, whatever connector 0 says', () => {
    for (const zero of [key('ReserveConnectorZeroSupported', 'true'), key('ReserveConnectorZeroSupported', 'garbage')]) {
      expect(verdict({ configurationKey: [key('SupportedFeatureProfiles', 'Core,SmartCharging'), zero] })).toMatchObject({
        support: 'Unsupported', evidence: { reservationProfile: 'not_listed' },
      });
    }
    expect(verdict({ configurationKey: [key('SupportedFeatureProfiles', 'Core')], unknownKey: ['ReserveConnectorZeroSupported'] }).support).toBe('Unsupported');
  });
  it('does not match a profile that merely contains the word', () => {
    expect(verdict({ configurationKey: [key('SupportedFeatureProfiles', 'Core,ReservationPlus'), key('ReserveConnectorZeroSupported', 'true')] }).support).toBe('Unsupported');
  });
  it('is Unsupported when connector 0 reservations are off or the station has no such key', () => {
    const profiles = key('SupportedFeatureProfiles', 'Core,Reservation');
    expect(verdict({ configurationKey: [profiles, key('ReserveConnectorZeroSupported', 'false')] })).toMatchObject({ support: 'Unsupported', evidence: { connectorZero: 'false' } });
    expect(verdict({ configurationKey: [profiles], unknownKey: ['ReserveConnectorZeroSupported'] })).toMatchObject({ support: 'Unsupported', evidence: { connectorZero: 'absent' } });
  });
  it('is Unknown when the station did not say, or said something unusable', () => {
    const profiles = key('SupportedFeatureProfiles', 'Core,Reservation');
    expect(verdict({ configurationKey: [profiles] })).toMatchObject({ support: 'Unknown', evidence: { connectorZero: 'unreadable' } });
    expect(verdict({ configurationKey: [profiles, key('ReserveConnectorZeroSupported', 'yes')] }).support).toBe('Unknown');
    expect(verdict({ configurationKey: [profiles, key('ReserveConnectorZeroSupported')] }).support).toBe('Unknown');
    expect(verdict({ configurationKey: [key('ReserveConnectorZeroSupported', 'true')] })).toMatchObject({ support: 'Unknown', evidence: { reservationProfile: 'unreadable' } });
    expect(verdict({ unknownKey: ['SupportedFeatureProfiles'] }).support).toBe('Unknown');
    expect(verdict({}).support).toBe('Unknown');
    expect(verdict({ configurationKey: [key('SupportedFeatureProfiles')] }).support).toBe('Unknown');
  });
  it('never carries station text into the evidence', () => {
    const o = verdict({ configurationKey: [key('SupportedFeatureProfiles', 'SECRET,<script>'), key('ReserveConnectorZeroSupported', 'SECRET-VALUE')] });
    expect(JSON.stringify(o)).not.toMatch(/SECRET|script/);
    expect(Object.values(o.evidence).every((v) => /^[a-z_]+$/.test(v))).toBe(true);
  });
  it('rejects a response that does not conform to the OCA schema', () => {
    for (const bad of [
      { configurationKey: [{ key: 'SupportedFeatureProfiles', value: 'Core' }] }, // readonly is required
      { configurationKey: 'nope' },
      { extra: true },
      'text',
      null,
    ]) {
      expect(parseReservationProbeResponse(bad).ok).toBe(false);
    }
  });
});
