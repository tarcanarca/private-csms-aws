import { describe, expect, it } from 'vitest';
import { parseReservationProbeResponse, toReservationProbeRequest } from './capability.js';

type Status = 'Accepted' | 'Rejected' | 'UnknownComponent' | 'UnknownVariable' | 'NotSupportedAttributeType';
const result = (variable: string, status: Status, value?: string, over: Record<string, unknown> = {}) => ({
  attributeStatus: status,
  component: { name: 'ReservationCtrlr' },
  variable: { name: variable },
  ...(value !== undefined && { attributeValue: value }),
  ...over,
});
const response = (...results: unknown[]) => ({ getVariableResult: results });
const all = (available: string, enabled: string, nonEvse: string) =>
  response(result('Available', 'Accepted', available), result('Enabled', 'Accepted', enabled), result('NonEvseSpecific', 'Accepted', nonEvse));
const verdict = (payload: unknown) => {
  const r = parseReservationProbeResponse(payload);
  if (!r.ok) throw new Error(`not ok: ${r.reason}`);
  return r.observation;
};

describe('2.0.1 reservation probe request', () => {
  it('reads the Actual attribute of the three ReservationCtrlr variables', () => {
    expect(toReservationProbeRequest()).toEqual({
      getVariableData: ['Available', 'Enabled', 'NonEvseSpecific'].map((name) => ({
        attributeType: 'Actual', component: { name: 'ReservationCtrlr' }, variable: { name },
      })),
    });
  });
});

describe('2.0.1 reservation probe verdict (ADR 0009 D9)', () => {
  it('is Supported when available, enabled and not tied to an EVSE', () => {
    expect(verdict(all('true', 'true', 'true'))).toEqual({
      support: 'Supported', enabled: true, evidence: { available: 'true', enabled: 'true', nonEvseSpecific: 'true' },
    });
  });
  it('keeps a supported but disabled controller apart from Unsupported', () => {
    expect(verdict(all('true', 'false', 'true'))).toMatchObject({ support: 'Supported', enabled: false });
  });
  it('is Unsupported when not available, or when reservations must name an EVSE', () => {
    expect(verdict(all('false', 'true', 'true')).support).toBe('Unsupported');
    expect(verdict(all('true', 'true', 'false')).support).toBe('Unsupported');
  });
  it('is Unsupported when the station has no ReservationCtrlr at all', () => {
    const none = response(result('Available', 'UnknownComponent'), result('Enabled', 'UnknownComponent'), result('NonEvseSpecific', 'UnknownComponent'));
    expect(verdict(none)).toMatchObject({ support: 'Unsupported', enabled: null, evidence: { available: 'unknown_component' } });
  });
  it('is Unknown while the unverified NonEvseSpecific variable cannot be read, so nothing is dispatched on a guess', () => {
    for (const nonEvse of [result('NonEvseSpecific', 'UnknownVariable'), result('NonEvseSpecific', 'Rejected'), result('NonEvseSpecific', 'NotSupportedAttributeType')]) {
      expect(verdict(response(result('Available', 'Accepted', 'true'), result('Enabled', 'Accepted', 'true'), nonEvse))).toMatchObject({
        support: 'Unknown', enabled: true, evidence: { nonEvseSpecific: 'unreadable' },
      });
    }
    expect(verdict(response(result('Available', 'Accepted', 'true'), result('Enabled', 'Accepted', 'true'))).support).toBe('Unknown');
  });
  it('is Unknown when Available or Enabled cannot be read', () => {
    expect(verdict(response(result('Available', 'UnknownVariable'), result('Enabled', 'Accepted', 'true'), result('NonEvseSpecific', 'Accepted', 'true'))).support).toBe('Unknown');
    expect(verdict(response(result('Available', 'Accepted', 'true'), result('Enabled', 'Rejected'), result('NonEvseSpecific', 'Accepted', 'true')))).toMatchObject({ support: 'Unknown', enabled: null });
  });
  it('is Unknown for a value that is not a boolean', () => {
    expect(verdict(all('1', 'true', 'true')).support).toBe('Unknown');
    expect(verdict(all('true', 'yes', 'true'))).toMatchObject({ support: 'Unknown', enabled: null });
    expect(verdict(response(result('Available', 'Accepted'), result('Enabled', 'Accepted', 'true'), result('NonEvseSpecific', 'Accepted', 'true'))).support).toBe('Unknown');
  });
  it('matches names case-insensitively and in any order, and reads true and false in any case', () => {
    const shuffled = response(
      result('nonevsespecific', 'Accepted', 'TRUE', { component: { name: 'reservationctrlr' } }),
      result('ENABLED', 'Accepted', ' True '),
      result('Available', 'Accepted', 'true', { attributeType: 'Actual' }),
    );
    expect(verdict(shuffled)).toMatchObject({ support: 'Supported', enabled: true });
  });
  it('ignores results for another component, an EVSE, an instance or another attribute type', () => {
    const noise = [
      result('Available', 'Accepted', 'true', { component: { name: 'OtherCtrlr' } }),
      result('Enabled', 'Accepted', 'true', { component: { name: 'ReservationCtrlr', evse: { id: 1 } } }),
      result('NonEvseSpecific', 'Accepted', 'true', { attributeType: 'Target' }),
      result('Available', 'Accepted', 'true', { variable: { name: 'Available', instance: 'x' } }),
    ];
    expect(verdict(response(...noise))).toMatchObject({ support: 'Unknown', evidence: { available: 'unreadable', enabled: 'unreadable', nonEvseSpecific: 'unreadable' } });
  });
  it('never carries station text into the evidence', () => {
    const o = verdict(response(result('Available', 'Accepted', 'SECRET<script>'), result('Enabled', 'Accepted', 'true'), result('NonEvseSpecific', 'Accepted', 'true')));
    expect(JSON.stringify(o)).not.toMatch(/SECRET|script/);
    expect(Object.values(o.evidence).every((v) => /^[a-z_]+$/.test(v))).toBe(true);
  });
  it('rejects a response that does not conform to the OCA schema', () => {
    for (const bad of [
      { getVariableResult: [] }, // minItems 1
      { getVariableResult: [{ attributeStatus: 'Accepted', component: { name: 'x' } }] }, // variable required
      { getVariableResult: [result('Available', 'Maybe' as Status)] },
      {},
      'text',
    ]) {
      expect(parseReservationProbeResponse(bad).ok).toBe(false);
    }
  });
});
