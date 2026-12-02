import { describe, expect, it } from 'vitest';
import { DEFAULT_STATION_POLICY as P, decideBoot, isOnline } from './index.js';

const now = new Date('2026-11-19T10:00:00.000Z');

describe('decideBoot', () => {
  it('rejects unknown stations with the retry interval', () => {
    expect(decideBoot(null, P, now)).toEqual({
      status: 'Rejected',
      intervalSeconds: P.retryIntervalSeconds,
      serverTime: now.toISOString(),
    });
  });
  it('accepts provisioned Accepted stations with the heartbeat interval', () => {
    const d = decideBoot({ stationId: 'A', registrationStatus: 'Accepted' }, P, now);
    expect(d.status).toBe('Accepted');
    expect(d.intervalSeconds).toBe(P.heartbeatIntervalSeconds);
  });
  it.each(['Pending', 'Rejected'] as const)('%s stations get the retry interval', (s) => {
    const d = decideBoot({ stationId: 'A', registrationStatus: s }, P, now);
    expect(d).toMatchObject({ status: s, intervalSeconds: P.retryIntervalSeconds });
  });
});

describe('isOnline', () => {
  const ago = (s: number) => new Date(now.getTime() - s * 1000).toISOString();
  it('is false when never seen', () => expect(isOnline(null, now, P)).toBe(false));
  it('is true within 2 x the heartbeat interval, boundary included', () => {
    expect(isOnline(ago(1), now, P)).toBe(true);
    expect(isOnline(ago(2 * P.heartbeatIntervalSeconds), now, P)).toBe(true);
  });
  it('is false beyond 2 x the heartbeat interval', () => {
    expect(isOnline(ago(2 * P.heartbeatIntervalSeconds + 1), now, P)).toBe(false);
  });
});
