import { describe, expect, it } from 'vitest';
import { INCIDENT_CATALOG, INCIDENT_TYPES, IncidentStateError, acknowledge, isIncidentType, resolve, type StoredIncident } from './incident.js';

const base: StoredIncident = {
  id: '11111111-1111-4111-8111-111111111111',
  type: 'StationOffline',
  severity: 'warning',
  subject: 'CP1',
  stationId: 'CP1',
  state: 'Open',
  summary: 's',
  details: {},
  detectedAt: '2026-12-14T10:00:00.000Z',
  lastSeenAt: '2026-12-14T10:00:00.000Z',
  acknowledgedAt: null,
  acknowledgedBy: null,
  resolvedAt: null,
  resolvedBy: null,
  resolution: null,
  rowVersion: 1,
};
const T1 = '2026-12-14T11:00:00.000Z';
const T2 = '2026-12-14T12:00:00.000Z';

describe('incident state machine (Open, Acknowledged, Resolved)', () => {
  it('acknowledge: Open becomes Acknowledged with who and when', () => {
    const r = acknowledge(base, 'anna', T1);
    expect(r.changed).toBe(true);
    expect(r.incident).toMatchObject({ state: 'Acknowledged', acknowledgedAt: T1, acknowledgedBy: 'anna' });
  });
  it('acknowledge twice changes nothing and keeps the first acknowledger', () => {
    const once = acknowledge(base, 'anna', T1).incident;
    const twice = acknowledge(once, 'bob', T2);
    expect(twice.changed).toBe(false);
    expect(twice.incident).toEqual(once);
  });
  it('resolve: from Open or Acknowledged, with who, when and why', () => {
    for (const from of [base, acknowledge(base, 'anna', T1).incident]) {
      const r = resolve(from, 'anna', 'fixed the modem', T2);
      expect(r.changed).toBe(true);
      expect(r.incident).toMatchObject({ state: 'Resolved', resolvedAt: T2, resolvedBy: 'anna', resolution: 'fixed the modem' });
    }
  });
  it('resolve twice changes nothing: the first reason stands', () => {
    const once = resolve(base, 'system', 'condition cleared', T1).incident;
    const twice = resolve(once, 'anna', 'other', T2);
    expect(twice.changed).toBe(false);
    expect(twice.incident.resolution).toBe('condition cleared');
  });
  it('a resolved incident cannot be acknowledged (an auto-resolved one included)', () => {
    const resolved = resolve(base, 'system', 'condition cleared', T1).incident;
    expect(() => acknowledge(resolved, 'anna', T2)).toThrow(IncidentStateError);
  });
  it('does not mutate its input', () => {
    const copy = structuredClone(base);
    acknowledge(base, 'a', T1);
    resolve(base, 'a', 'r', T1);
    expect(base).toEqual(copy);
  });
});

describe('incident catalogue', () => {
  it('every type has a severity, a fixed summary and a recovery mode', () => {
    for (const t of INCIDENT_TYPES) {
      const c = INCIDENT_CATALOG[t];
      expect(['warning', 'critical']).toContain(c.severity);
      expect(c.summary.length).toBeGreaterThan(10);
    }
  });
  it('only InboxConflict is resolved by an operator: a duplicate that conflicted cannot "clear"', () => {
    expect(INCIDENT_TYPES.filter((t) => !INCIDENT_CATALOG[t].autoResolve)).toEqual(['InboxConflict']);
  });
  it('SessionIncomplete and InboxConflict are critical (they can mean lost or contradictory records)', () => {
    expect(INCIDENT_TYPES.filter((t) => INCIDENT_CATALOG[t].severity === 'critical').sort()).toEqual(['InboxConflict', 'SessionIncomplete']);
  });
  it('isIncidentType', () => {
    expect(isIncidentType('StationOffline')).toBe(true);
    expect(isIncidentType('Nope')).toBe(false);
  });
});
