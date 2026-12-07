import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { matchesRemoteStart, matchesRemoteStopCompletion, withinMatchWindow, type RemoteStartMatchInput } from './index.js';

const T0 = '2025-01-01T00:00:00.000Z';
const WINDOW = 120_000;
const at = (ms: number) => new Date(Date.parse(T0) + ms).toISOString();

function input(over: {
  protocol?: '1.6' | '2.0.1';
  command?: Partial<RemoteStartMatchInput['command']>;
  observation?: Partial<RemoteStartMatchInput['observation']>;
}): RemoteStartMatchInput {
  return {
    protocol: over.protocol ?? '1.6',
    command: { idTagHash: 'h1', connectorId: 1, evseId: null, remoteStartId: null, ...over.command },
    observation: { idTagHash: 'h1', connectorId: 1, evseId: null, remoteStartId: null, observedAt: at(1000), ...over.observation },
    dispatchedAt: T0,
    matchWindowMs: WINDOW,
  };
}

describe('matchesRemoteStart 1.6', () => {
  it('matches on hash and connector', () => {
    expect(matchesRemoteStart(input({}))).toBe(true);
  });
  it('rejects another tag or connector', () => {
    expect(matchesRemoteStart(input({ observation: { idTagHash: 'h2' } }))).toBe(false);
    expect(matchesRemoteStart(input({ observation: { connectorId: 2 } }))).toBe(false);
    expect(matchesRemoteStart(input({ observation: { idTagHash: null } }))).toBe(false);
  });
  it('a command without connector matches any connector', () => {
    expect(matchesRemoteStart(input({ command: { connectorId: null }, observation: { connectorId: 7 } }))).toBe(true);
  });
});

describe('matchesRemoteStart 2.0.1', () => {
  const p = { protocol: '2.0.1' as const };
  it('uses remoteStartId when both present, even if the tag differs', () => {
    expect(matchesRemoteStart(input({ ...p, command: { remoteStartId: 5 }, observation: { remoteStartId: 5, idTagHash: 'other' } }))).toBe(true);
    expect(matchesRemoteStart(input({ ...p, command: { remoteStartId: 5, evseId: 1 }, observation: { remoteStartId: 6, evseId: 1 } }))).toBe(false);
  });
  it('falls back to hash and EVSE when one side has no remoteStartId', () => {
    expect(matchesRemoteStart(input({ ...p, command: { remoteStartId: 5, evseId: 1 }, observation: { evseId: 1 } }))).toBe(true);
    expect(matchesRemoteStart(input({ ...p, command: { evseId: 1 }, observation: { evseId: 2 } }))).toBe(false);
    expect(matchesRemoteStart(input({ ...p, command: { evseId: 1 }, observation: { evseId: null } }))).toBe(false);
    expect(matchesRemoteStart(input({ ...p, command: { evseId: null }, observation: { evseId: 2 } }))).toBe(true);
    expect(matchesRemoteStart(input({ ...p, command: { evseId: 1 }, observation: { evseId: 1, idTagHash: 'h2' } }))).toBe(false);
  });
  it('does not use connectorId', () => {
    expect(matchesRemoteStart(input({ ...p, command: { connectorId: 1 }, observation: { connectorId: 9 } }))).toBe(true);
  });
});

describe('match window', () => {
  it('is inclusive at both ends and exclusive outside', () => {
    expect(matchesRemoteStart(input({ observation: { observedAt: at(0) } }))).toBe(true);
    expect(matchesRemoteStart(input({ observation: { observedAt: at(WINDOW) } }))).toBe(true);
    expect(matchesRemoteStart(input({ observation: { observedAt: at(-1) } }))).toBe(false);
    expect(matchesRemoteStart(input({ observation: { observedAt: at(WINDOW + 1) } }))).toBe(false);
  });
  it('rejects unparsable instants', () => {
    expect(withinMatchWindow('nope', T0, WINDOW)).toBe(false);
    expect(withinMatchWindow(T0, 'nope', WINDOW)).toBe(false);
  });
  it('property: inside iff offset in [0, window]', () => {
    fc.assert(
      fc.property(fc.integer({ min: -500_000, max: 500_000 }), fc.integer({ min: 0, max: 300_000 }), (offset, w) => {
        expect(withinMatchWindow(at(offset), T0, w)).toBe(offset >= 0 && offset <= w);
      }),
    );
  });
});

describe('matchesRemoteStopCompletion', () => {
  it('matches only the target session', () => {
    expect(matchesRemoteStopCompletion('a', 'a')).toBe(true);
    expect(matchesRemoteStopCompletion('a', 'b')).toBe(false);
  });
});
