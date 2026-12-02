import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const base = {
  DATABASE_URL: 'postgres://x',
  INTERNAL_API_TOKEN: 'a',
  OPERATOR_API_TOKEN: 'b',
  IDTAG_PEPPER: 'p'.repeat(32),
};

describe('loadConfig IDTAG_PEPPER', () => {
  it('accepts a pepper of 32 bytes', () => {
    expect(loadConfig(base).idTagPepper).toBe(base.IDTAG_PEPPER);
  });
  it('requires the pepper', () => {
    expect(() => loadConfig({ ...base, IDTAG_PEPPER: '' })).toThrow(/IDTAG_PEPPER/);
  });
  it('refuses a pepper shorter than 32 bytes', () => {
    expect(() => loadConfig({ ...base, IDTAG_PEPPER: 'p'.repeat(31) })).toThrow(/at least 32 bytes/);
  });
});
