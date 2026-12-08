import { describe, expect, it } from 'vitest';
import { RemoteStartRequestSchema, RemoteStopRequestSchema } from './index.js';

// Regression: the operator API once stripped `evseId` (the schema did not list it), so the OCPP CALL never carried it.
describe('remote command request contracts', () => {
  it('RemoteStart keeps evseId and connectorId through parsing', () => {
    expect(RemoteStartRequestSchema.parse({ idTag: 'TAG1', evseId: 2, connectorId: 1 })).toEqual({ idTag: 'TAG1', evseId: 2, connectorId: 1 });
  });
  it('RemoteStart rejects evseId 0, a fractional evseId and unknown fields instead of dropping them', () => {
    expect(() => RemoteStartRequestSchema.parse({ idTag: 'TAG1', evseId: 0 })).toThrow();
    expect(() => RemoteStartRequestSchema.parse({ idTag: 'TAG1', evseId: 1.5 })).toThrow();
    expect(() => RemoteStartRequestSchema.parse({ idTag: 'TAG1', evseID: 2 })).toThrow();
  });
  it('RemoteStop rejects unknown fields', () => {
    expect(() => RemoteStopRequestSchema.parse({ evseId: 1 })).toThrow();
  });
});
