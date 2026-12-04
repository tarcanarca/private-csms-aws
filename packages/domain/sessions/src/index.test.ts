import type { StartTransactionRequest } from '@csms/contracts';
import { describe, expect, it } from 'vitest';
import {
  decodeSessionCursor,
  encodeSessionCursor,
  decideStop,
  isNewerStatus,
  payloadHash,
  planSessionStart,
  sessionEnergyWh,
  sessionStartedEvent,
  toMeterSamples,
  type SessionRecord,
} from './index.js';

const req: StartTransactionRequest = {
  stationId: 'CP1', ocppVersion: '1.6', connectionId: '11111111-1111-4111-8111-111111111111', ocppMessageId: 'm1',
  receivedAt: '2026-12-02T10:00:01.000Z', connectorId: 2, idTag: 'RAWTAG', meterStartWh: 1234,
  timestamp: '2026-12-02T10:00:00.000Z',
};
const tag = { hash: 'a'.repeat(64), hint: '****WTAG', status: 'Invalid' as const };

describe('planSessionStart', () => {
  it('builds the natural key from station data and flags the authorization status', () => {
    const s = planSessionStart(req, tag);
    expect(s).toMatchObject({
      stationId: 'CP1', connectorId: 2, idTagHash: tag.hash, startedAt: req.timestamp, meterStartWh: 1234,
      authorizationStatus: 'Invalid', reservationId: null,
    });
    expect(JSON.stringify(s)).not.toContain('RAWTAG');
  });
});

describe('sessionStartedEvent', () => {
  it('carries no raw tag and no tag hash', () => {
    const rec: SessionRecord = { ...planSessionStart(req, tag), id: 'id-1', transactionId: 7, state: 'Active', rowVersion: 1 };
    const e = sessionStartedEvent(rec);
    expect(e).toMatchObject({ eventType: 'SessionStarted', aggregateId: 'id-1', payload: { transactionId: 7 } });
    expect(JSON.stringify(e)).not.toContain('RAWTAG');
    expect(JSON.stringify(e)).not.toContain(tag.hash);
  });
});

describe('decideStop', () => {
  const stop = { meterStopWh: 5000, timestamp: '2026-12-02T11:00:00Z' };
  it('applies to an Active session', () => {
    expect(decideStop({ state: 'Active', stop: null }, stop)).toBe('apply');
  });
  it('is a duplicate for the same values on a Completed session (offset-insensitive)', () => {
    const stored = { stoppedAt: '2026-12-02T11:00:00.000Z', meterStopWh: 5000, reason: null };
    expect(decideStop({ state: 'Completed', stop: stored }, { ...stop, timestamp: '2026-12-02T12:00:00+01:00' })).toBe('duplicate');
  });
  it('is a conflict for different values on a Completed session', () => {
    const stored = { stoppedAt: '2026-12-02T11:00:00.000Z', meterStopWh: 5000, reason: null };
    expect(decideStop({ state: 'Completed', stop: stored }, { ...stop, meterStopWh: 5001 })).toBe('conflict');
    expect(decideStop({ state: 'Completed', stop: stored }, { ...stop, timestamp: '2026-12-02T11:00:01Z' })).toBe('conflict');
  });
});

describe('toMeterSamples', () => {
  const mv = [{ timestamp: '2026-12-02T10:00:00Z', sampledValue: [{ value: '12.5', unit: 'kWh' }, { value: 'n/a', measurand: 'SoC' }] }];
  it('defaults the measurand, parses numbers, and keeps non-numeric values as text', () => {
    const [a, b] = toMeterSamples(mv);
    expect(a).toMatchObject({ measurand: 'Energy.Active.Import.Register', unit: 'kWh', value: '12.5', valueNumeric: 12.5 });
    expect(b).toMatchObject({ measurand: 'SoC', valueNumeric: null });
  });
  it('gives the same fingerprint for the same reading, also with another time-zone offset', () => {
    const again = toMeterSamples([{ ...mv[0]!, timestamp: '2026-12-02T11:00:00+01:00' }]);
    expect(again.map((s) => s.fingerprint)).toEqual(toMeterSamples(mv).map((s) => s.fingerprint));
  });
  it('gives a different fingerprint for a different value', () => {
    const other = toMeterSamples([{ ...mv[0]!, sampledValue: [{ value: '12.6', unit: 'kWh' }] }]);
    expect(other[0]!.fingerprint).not.toBe(toMeterSamples(mv)[0]!.fingerprint);
  });
});

describe('isNewerStatus', () => {
  it('applies when nothing is stored or the incoming status is strictly newer', () => {
    expect(isNewerStatus(null, '2026-12-02T10:00:00Z')).toBe(true);
    expect(isNewerStatus('2026-12-02T10:00:00Z', '2026-12-02T10:00:01Z')).toBe(true);
    expect(isNewerStatus('2026-12-02T10:00:00Z', '2026-12-02T10:00:00Z')).toBe(false);
    expect(isNewerStatus('2026-12-02T10:00:00Z', '2026-12-02T09:59:59Z')).toBe(false);
  });
});

describe('payloadHash', () => {
  it('ignores key order and undefined values', () => {
    expect(payloadHash({ a: 1, b: { c: 2, d: undefined } })).toBe(payloadHash({ b: { c: 2 }, a: 1 }));
    expect(payloadHash({ a: 1 })).not.toBe(payloadHash({ a: 2 }));
  });
});

describe('sessionEnergyWh', () => {
  const sample = (value: number, unit: string | null, at: string, extra: Record<string, unknown> = {}) => ({
    measurand: 'Energy.Active.Import.Register', unit, valueNumeric: value, sampledAt: at, phase: null, ...extra,
  });
  it('uses meterStop - meterStart once stopped', () => {
    expect(sessionEnergyWh({ meterStartWh: 1000, stop: { stoppedAt: 'x', meterStopWh: 4500, reason: null } }, [])).toBe(3500);
  });
  it('uses the latest energy register reading while active, converting kWh', () => {
    const samples = [sample(2000, 'Wh', '2026-12-02T10:00:00Z'), sample(3.5, 'kWh', '2026-12-02T10:05:00Z'), sample(9, 'kWh', '2026-12-02T10:01:00Z', { phase: 'L1' })];
    expect(sessionEnergyWh({ meterStartWh: 1000, stop: null }, samples)).toBe(2500);
  });
  it('is null while active without an energy reading', () => {
    expect(sessionEnergyWh({ meterStartWh: 1000, stop: null }, [])).toBeNull();
  });
  it('is null when meterStart is unknown (2.0.1 Started without a reading)', () => {
    expect(sessionEnergyWh({ meterStartWh: null, stop: { stoppedAt: 'x', meterStopWh: 4500, reason: null } }, [])).toBeNull();
  });
  it('falls back to the latest reading when the stop has no meter value', () => {
    const samples = [sample(1800, 'Wh', '2026-12-02T10:00:00Z')];
    expect(sessionEnergyWh({ meterStartWh: 1000, stop: { stoppedAt: 'x', meterStopWh: null, reason: null } }, samples)).toBe(800);
  });
});

describe('session cursor (ADR 0007 R1)', () => {
  const c = { startedAt: '2026-12-02T10:00:00.000Z', id: '11111111-1111-4111-8111-111111111111' };
  it('round-trips', () => {
    expect(decodeSessionCursor(encodeSessionCursor(c))).toEqual(c);
  });
  it.each(['', '12', 'not base64!', Buffer.from('x|y').toString('base64url'), Buffer.from(`2026-12-02T10:00:00Z|${c.id}`).toString('base64url'), Buffer.from(`${c.startedAt}|${c.id}|z`).toString('base64url')])(
    'rejects %j',
    (raw) => expect(decodeSessionCursor(raw)).toBeNull(),
  );
});
