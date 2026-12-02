import { describe, expect, it } from 'vitest';
import { IdTagHasher, decideAuthorization, maskIdTag, normalizeIdTag } from './index.js';

const PEPPER = 'p'.repeat(32);

describe('decideAuthorization', () => {
  it.each([
    ['unknown tag', null, 'Invalid'],
    ['active driver, unblocked tag', { blocked: false, driverActive: true }, 'Accepted'],
    // FOLLOW-UP(ADR-0006 F1): the next two must become Blocked when that status is introduced.
    ['blocked tag', { blocked: true, driverActive: true }, 'Invalid'],
    ['deactivated driver', { blocked: false, driverActive: false }, 'Invalid'],
    ['blocked tag of a deactivated driver', { blocked: true, driverActive: false }, 'Invalid'],
  ] as const)('%s -> %s', (_name, tag, expected) => {
    expect(decideAuthorization(tag)).toBe(expected);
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
