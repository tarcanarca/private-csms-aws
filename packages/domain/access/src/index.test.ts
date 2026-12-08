import { describe, expect, it } from 'vitest';
import { IdTagHasher, decideAuthorization, deriveDriverGroupToken, maskIdTag, normalizeIdTag, type TagForAuthorization } from './index.js';

const PEPPER = 'p'.repeat(32);

const identity = { driverId: '0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d', driverGroupToken: '4A6B8C7D8E9F0A1B2C3D' };
const tagOf = (blocked: boolean, driverActive: boolean): TagForAuthorization => ({ blocked, driverActive, ...identity });
describe('decideAuthorization', () => {
  it.each([
    ['unknown tag', null, 'Invalid'],
    ['active driver, unblocked tag', tagOf(false, true), 'Accepted'],
    // FOLLOW-UP(ADR-0006 F1): the next two must become Blocked when that status is introduced.
    ['blocked tag', tagOf(true, true), 'Invalid'],
    ['deactivated driver', tagOf(false, false), 'Invalid'],
    ['blocked tag of a deactivated driver', tagOf(true, false), 'Invalid'],
  ] as const)('%s -> %s', (_name, tag, expected) => {
    expect(decideAuthorization(tag)).toBe(expected);
  });
});
describe('deriveDriverGroupToken (ADR 0009 D5)', () => {
  it('is the last 20 hexadecimal characters of the UUID, uppercase', () => {
    expect(deriveDriverGroupToken('0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d')).toBe('4A6B8C7D8E9F0A1B2C3D');
  });
  it('fits the OCPP 1.6 idTag limit, is uppercase hex, and differs for the sequential demo drivers', () => {
    const demo = [1, 2, 3].map((n) => deriveDriverGroupToken(`00000000-0000-4000-8000-00000000000${n}`));
    expect(new Set(demo).size).toBe(3);
    for (const t of demo) expect(t).toMatch(/^[0-9A-F]{20}$/);
  });
  it('ignores the case of the UUID and rejects anything that is not a UUID', () => {
    expect(deriveDriverGroupToken('AABBCCDD-EEFF-4A11-8B22-C3D4E5F60718')).toBe(deriveDriverGroupToken('aabbccdd-eeff-4a11-8b22-c3d4e5f60718'));
    expect(() => deriveDriverGroupToken('not-a-uuid')).toThrow(RangeError);
  });
});

describe('IdTagHasher', () => {
  it('is stable for the same pepper and tag, and case-insensitive', () => {
    const a = new IdTagHasher(PEPPER);
    const b = new IdTagHasher(PEPPER);
    expect(a.hash('04A1B2C3')).toBe(b.hash('04A1B2C3'));
    expect(a.hash('04a1b2c3')).toBe(a.hash('04A1B2C3'));
    expect(a.hash('04A1B2C3')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes with the pepper and never contains the raw tag', () => {
    const tag = '04A1B2C3';
    const h1 = new IdTagHasher(PEPPER).hash(tag);
    const h2 = new IdTagHasher('q'.repeat(32)).hash(tag);
    expect(h1).not.toBe(h2);
    expect(h1.toUpperCase()).not.toContain(tag);
  });

  it('refuses a pepper shorter than 32 bytes', () => {
    expect(() => new IdTagHasher('short')).toThrow(/at least 32 bytes/);
  });
});

describe('maskIdTag / normalizeIdTag', () => {
  it('shows only the last four characters, upper-cased', () => {
    expect(maskIdTag('04a1b2c3')).toBe('****B2C3');
    expect(maskIdTag('ABCD')).toBe('****');
  });
  it('trims and upper-cases', () => expect(normalizeIdTag(' ab1 ')).toBe('AB1'));
});
