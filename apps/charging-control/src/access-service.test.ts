import type { DriverView, IdTagView } from '@csms/contracts';
import { IdTagHasher, type AccessRepository, type TagForAuthorization } from '@csms/domain-access';
import { describe, expect, it, vi } from 'vitest';
import { AccessService } from './access-service.js';

function setup(tag: TagForAuthorization | null) {
  const findTagForAuthorization = vi.fn(async () => tag);
  const repo: AccessRepository = {
    findTagForAuthorization,
    createDriver: async () => ({}) as DriverView,
    getDriver: async () => null,
    listDrivers: async () => [],
    setDriverActive: async () => ({}) as DriverView,
    enrolTag: async () => ({}) as IdTagView,
    listTags: async () => [],
    setTagBlocked: async () => ({}) as IdTagView,
  };
  return { findTagForAuthorization, service: new AccessService(repo, new IdTagHasher('p'.repeat(32))) };
}
const ok: TagForAuthorization = { blocked: false, driverActive: true };

// ADR 0007 R4: RFID-like 2.0.1 token types share the 1.6 tag table; every other type is Invalid without a lookup.
describe('AccessService token types (ADR 0007 R4)', () => {
  it('looks up 1.6 tags (no type) and RFID-like 2.0.1 types', async () => {
    for (const idTokenType of [undefined, 'ISO14443', 'ISO15693', 'Local', 'Central'] as const) {
      const { service, findTagForAuthorization } = setup(ok);
      expect(await service.authorize({ idTag: 'TAG', ...(idTokenType && { idTokenType }) })).toEqual({ status: 'Accepted' });
      expect(findTagForAuthorization).toHaveBeenCalledOnce();
    }
  });
  it('answers Invalid for other 2.0.1 types without a lookup', async () => {
    for (const idTokenType of ['NoAuthorization', 'KeyCode', 'eMAID', 'MacAddress'] as const) {
      const { service, findTagForAuthorization } = setup(ok);
      expect(await service.authorize({ idTag: 'TAG', idTokenType })).toEqual({ status: 'Invalid' });
      expect(findTagForAuthorization).not.toHaveBeenCalled();
    }
  });
  it('applies the same rule in resolveTag and still returns the hash and hint', async () => {
    const { service, findTagForAuthorization } = setup(ok);
    const r = await service.resolveTag('abcdTAG1', 'KeyCode');
    expect(r).toMatchObject({ status: 'Invalid', hint: '****TAG1' });
    expect(r.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(findTagForAuthorization).not.toHaveBeenCalled();
    expect((await service.resolveTag('abcdTAG1', 'ISO14443')).status).toBe('Accepted');
  });
  it('hashes the same tag identically for 1.6 and 2.0.1, case-insensitively', async () => {
    const { service } = setup(ok);
    expect((await service.resolveTag('demotag001')).hash).toBe((await service.resolveTag('DEMOTAG001', 'ISO14443')).hash);
  });
});
