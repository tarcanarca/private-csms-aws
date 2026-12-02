import type { StartTransactionRequest } from '@csms/contracts';
import { describe, expect, it } from 'vitest';
import { planSessionStart, sessionStartedEvent, type SessionRecord } from './index.js';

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
