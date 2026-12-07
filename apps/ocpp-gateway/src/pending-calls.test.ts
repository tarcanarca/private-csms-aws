import { afterEach, describe, expect, it, vi } from 'vitest';
import { PendingCalls } from './pending-calls.js';

afterEach(() => vi.useRealTimers());

describe('PendingCalls', () => {
  it('resolves a result and refuses a duplicate response', async () => {
    const p = new PendingCalls();
    const done = p.register('a', 1000);
    expect(p.resolveResult('a', { status: 'Accepted' })).toBe(true);
    await expect(done).resolves.toEqual({ kind: 'result', payload: { status: 'Accepted' } });
    expect(p.resolveResult('a', {})).toBe(false);
    expect(p.size).toBe(0);
  });
  it('resolves a CALLERROR', async () => {
    const p = new PendingCalls();
    const done = p.register('a', 1000);
    expect(p.resolveError('a', 'NotSupported', 'nope')).toBe(true);
    await expect(done).resolves.toEqual({ kind: 'error', code: 'NotSupported', description: 'nope' });
  });
  it('returns false for an unknown id', () => {
    const p = new PendingCalls();
    expect(p.resolveResult('x', {})).toBe(false);
    expect(p.resolveError('x', 'c', 'd')).toBe(false);
  });
  it('times out, and a late response is then ignored', async () => {
    vi.useFakeTimers();
    const p = new PendingCalls();
    const done = p.register('a', 500);
    await vi.advanceTimersByTimeAsync(500);
    await expect(done).resolves.toEqual({ kind: 'timeout' });
    expect(p.resolveResult('a', { status: 'Accepted' })).toBe(false);
  });
  it('clears the timer when settled by a response', async () => {
    vi.useFakeTimers();
    const p = new PendingCalls();
    const done = p.register('a', 500);
    p.resolveResult('a', {});
    await done;
    expect(vi.getTimerCount()).toBe(0);
  });
  it('failAll settles every pending call as connection_lost and clears timers', async () => {
    vi.useFakeTimers();
    const p = new PendingCalls();
    const a = p.register('a', 500);
    const b = p.register('b', 500);
    p.failAll('connection_lost');
    await expect(Promise.all([a, b])).resolves.toEqual([{ kind: 'connection_lost' }, { kind: 'connection_lost' }]);
    expect(vi.getTimerCount()).toBe(0);
    expect(p.size).toBe(0);
  });
  it('rejects a duplicate message id', () => {
    const p = new PendingCalls();
    void p.register('a', 1000);
    expect(() => p.register('a', 1000)).toThrow(/Duplicate/);
    p.failAll('connection_lost');
  });
  it('unrefs its timers so they never hold the process open', () => {
    const p = new PendingCalls();
    const spy = vi.spyOn(globalThis, 'setTimeout');
    void p.register('a', 1000);
    const timer = spy.mock.results[0]!.value as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(false);
    spy.mockRestore();
    p.failAll('connection_lost');
  });
});
