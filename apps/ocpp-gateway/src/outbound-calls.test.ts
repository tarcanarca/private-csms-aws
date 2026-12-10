import { describe, expect, it } from 'vitest';
import { OutboundCalls } from './outbound-calls.js';
import { PendingCalls } from './pending-calls.js';
import type { ConnectionHandle } from './server.js';

function connection(opts: { open?: boolean; onSend?: (frame: string, calls: PendingCalls) => void } = {}) {
  const pendingCalls = new PendingCalls();
  const sent: string[] = [];
  const handle: ConnectionHandle = {
    connectionId: '33333333-3333-4333-8333-333333333333',
    protocol: 'ocpp1.6',
    epoch: 1,
    pendingCalls,
    send: (f) => {
      if (opts.open === false) throw new Error('Socket is not open');
      sent.push(f);
      opts.onSend?.(f, pendingCalls);
    },
  };
  return { handle, pendingCalls, sent };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

describe('OutboundCalls.serialize', () => {
  it('runs the tasks of one station one after another, in order, even when an earlier one is slow', async () => {
    const calls = new OutboundCalls();
    const order: string[] = [];
    const slow = calls.serialize('CS-1', async () => {
      order.push('a:start');
      await new Promise((r) => setTimeout(r, 30));
      order.push('a:end');
    });
    const fast = calls.serialize('CS-1', async () => void order.push('b'));
    await Promise.all([slow, fast]);
    expect(order).toEqual(['a:start', 'a:end', 'b']);
  });
  it('does not make different stations wait for one another', async () => {
    const calls = new OutboundCalls();
    let release!: () => void;
    const blocked = calls.serialize('CS-1', () => new Promise<void>((r) => (release = r)));
    let other = false;
    await calls.serialize('CS-2', async () => void (other = true));
    expect(other).toBe(true);
    release();
    await blocked;
  });
  it('a failing task rejects its own caller and does not block the next one', async () => {
    const calls = new OutboundCalls();
    const failing = calls.serialize('CS-1', async () => {
      throw new Error('boom');
    });
    const next = calls.serialize('CS-1', async () => 'ok');
    await expect(failing).rejects.toThrow('boom');
    await expect(next).resolves.toBe('ok');
  });
  it('forgets a station once its queue is empty', async () => {
    const calls = new OutboundCalls();
    await calls.serialize('CS-1', async () => undefined);
    await tick();
    expect((calls as unknown as { chains: Map<string, unknown> }).chains.size).toBe(0);
  });
});

describe('OutboundCalls.send', () => {
  it('registers before writing, so a response that arrives inside the write is not lost', async () => {
    const { handle } = connection({ onSend: (_f, calls) => void calls.resolveResult('m1', { status: 'Accepted' }) });
    await expect(new OutboundCalls().send(handle, 'm1', '[2,"m1","X",{}]', 1_000)).resolves.toEqual({ kind: 'result', payload: { status: 'Accepted' } });
  });
  it('writes the frame it was given, once', async () => {
    const c = connection({ onSend: (_f, calls) => void calls.resolveResult('m1', {}) });
    await new OutboundCalls().send(c.handle, 'm1', 'FRAME', 1_000);
    expect(c.sent).toEqual(['FRAME']);
  });
  it('reports not_sent when the socket refuses the write, and leaves nothing pending', async () => {
    const c = connection({ open: false });
    await expect(new OutboundCalls().send(c.handle, 'm1', 'F', 1_000)).resolves.toEqual({ kind: 'not_sent' });
    expect(c.pendingCalls.size).toBe(0);
  });
  it('reports a timeout, an error response and a lost connection as such', async () => {
    const calls = new OutboundCalls();
    const t = connection();
    await expect(calls.send(t.handle, 'm1', 'F', 5)).resolves.toEqual({ kind: 'timeout' });
    const e = connection({ onSend: (_f, p) => void p.resolveError('m2', 'NotSupported', 'x') });
    await expect(calls.send(e.handle, 'm2', 'F', 1_000)).resolves.toEqual({ kind: 'error', code: 'NotSupported', description: 'x' });
    const l = connection();
    const lost = calls.send(l.handle, 'm3', 'F', 1_000);
    l.pendingCalls.failAll('connection_lost');
    await expect(lost).resolves.toEqual({ kind: 'connection_lost' });
  });
});
