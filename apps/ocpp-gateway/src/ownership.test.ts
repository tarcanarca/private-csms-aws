import { createLogger } from '@csms/observability';
import { describe, expect, it, vi } from 'vitest';
import type { ConnectivityResult } from '@csms/contracts';
import { GatewayOwnership, type LeasePort, type WakeupPort } from './ownership.js';
import type { ConnectionContext } from './server.js';
import type { RenewResult } from './lease.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup(over: { result?: ConnectivityResult | null; lease?: Partial<LeasePort> } = {}) {
  const lease: LeasePort = {
    register: vi.fn(async () => true),
    renew: vi.fn(async (): Promise<RenewResult> => 'ok'),
    release: vi.fn(async () => true),
    ...over.lease,
  };
  const wakeups: WakeupPort = { start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined) };
  const reporter = { connected: vi.fn(async () => ('result' in over ? over.result! : { recorded: true as const, connectionEpoch: 4 })) };
  const delivery = { deliver: vi.fn(async () => undefined), deliverQueued: vi.fn(async () => undefined) };
  const closeClients = vi.fn(async () => undefined);
  const own = new GatewayOwnership(reporter, lease, wakeups, createLogger('test', 'silent'), { gatewayInstanceId: 'gw-a', renewMs: 20, retryBaseMs: 10 }, closeClients);
  own.bindDelivery(delivery);
  let open = true;
  const ctx: ConnectionContext & { epoch: number | null } = {
    stationId: 'CP1',
    connectionId: 'conn-1',
    epoch: null,
    setEpoch(e) {
      this.epoch = e;
      return true;
    },
    close: vi.fn(() => {
      open = false;
    }),
    isOpen: () => open,
  };
  return { own, lease, wakeups, reporter, delivery, ctx, closeClients };
}

describe('GatewayOwnership', () => {
  it('registers the lease with Control\'s epoch, sets the epoch, then delivers queued commands', async () => {
    const t = setup();
    t.own.onConnected(t.ctx);
    await vi.waitFor(() => expect(t.delivery.deliverQueued).toHaveBeenCalledWith('CP1'));
    expect(t.ctx.epoch).toBe(4);
    expect(t.lease.register).toHaveBeenCalledWith('CP1', 'gw-a', 'conn-1', 4);
    expect(t.ctx.close).not.toHaveBeenCalled();
    t.own.onClosed('CP1', 'conn-1');
  });

  it('closes the new socket with 4000 when Control says a newer connection owns the station', async () => {
    const t = setup({ result: { recorded: true, superseded: true } });
    t.own.onConnected(t.ctx);
    await vi.waitFor(() => expect(t.ctx.close).toHaveBeenCalledWith(4000, expect.any(String)));
    expect(t.lease.register).not.toHaveBeenCalled();
    expect(t.delivery.deliverQueued).not.toHaveBeenCalled();
    expect(t.ctx.epoch).toBeNull();
  });

  it('does nothing without an epoch when Control never answered', async () => {
    const t = setup({ result: null });
    t.own.onConnected(t.ctx);
    await sleep(30);
    expect(t.ctx.epoch).toBeNull();
    expect(t.lease.register).not.toHaveBeenCalled();
    expect(t.delivery.deliverQueued).not.toHaveBeenCalled();
    expect(t.ctx.close).not.toHaveBeenCalled();
  });

  it('a lease that already holds a higher epoch closes the socket with 4000', async () => {
    const t = setup({ lease: { register: vi.fn(async () => false) } });
    t.own.onConnected(t.ctx);
    await vi.waitFor(() => expect(t.ctx.close).toHaveBeenCalledWith(4000, expect.any(String)));
    expect(t.delivery.deliverQueued).not.toHaveBeenCalled();
  });

  it('renews on the interval; superseded closes the socket with 4000 and stops renewing', async () => {
    let n = 0;
    const t = setup({ lease: { renew: vi.fn(async (): Promise<RenewResult> => (++n >= 3 ? 'superseded' : 'ok')) } });
    t.own.onConnected(t.ctx);
    await vi.waitFor(() => expect(t.ctx.close).toHaveBeenCalledWith(4000, expect.any(String)));
    const calls = (t.lease.renew as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(calls).toBe(3);
    await sleep(60);
    expect((t.lease.renew as ReturnType<typeof vi.fn>).mock.calls.length).toBe(calls);
  });

  it('renew "missing" re-registers with the same epoch; if a higher epoch exists it counts as superseded', async () => {
    let reg = 0;
    const t = setup({
      lease: {
        renew: vi.fn(async (): Promise<RenewResult> => 'missing'),
        register: vi.fn(async () => ++reg === 1), // first register ok, the re-register is refused
      },
    });
    t.own.onConnected(t.ctx);
    await vi.waitFor(() => expect(t.ctx.close).toHaveBeenCalledWith(4000, expect.any(String)));
    expect(t.lease.register).toHaveBeenNthCalledWith(2, 'CP1', 'gw-a', 'conn-1', 4);
  });

  it('renew "missing" with a successful re-register keeps the connection', async () => {
    let first = true;
    const t = setup({
      lease: {
        renew: vi.fn(async (): Promise<RenewResult> => {
          if (first) {
            first = false;
            return 'missing';
          }
          return 'ok';
        }),
      },
    });
    t.own.onConnected(t.ctx);
    await vi.waitFor(() => expect(t.lease.register).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(t.delivery.deliverQueued).toHaveBeenCalledTimes(2)); // connect + after the re-register
    await sleep(60);
    expect(t.delivery.deliverQueued).toHaveBeenCalledTimes(2);
    expect(t.ctx.close).not.toHaveBeenCalled();
    t.own.onClosed('CP1', 'conn-1');
  });
  it('renew throws twice, then succeeds: queued commands are listed once more', async () => {
    let n = 0;
    const t = setup({
      lease: {
        renew: vi.fn(async (): Promise<RenewResult> => {
          if (++n <= 2) throw new Error('down');
          return 'ok';
        }),
      },
    });
    t.own.onConnected(t.ctx);
    await vi.waitFor(() => expect(t.delivery.deliverQueued).toHaveBeenCalledTimes(2));
    await sleep(80);
    expect(t.delivery.deliverQueued).toHaveBeenCalledTimes(2);
    t.own.onClosed('CP1', 'conn-1');
  });
  it('steady-state renews never list queued commands again', async () => {
    const t = setup();
    t.own.onConnected(t.ctx);
    await vi.waitFor(() => expect((t.lease.renew as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(3));
    expect(t.delivery.deliverQueued).toHaveBeenCalledTimes(1);
    t.own.onClosed('CP1', 'conn-1');
  });

  it('Redis down at connect: epoch still set, queued commands still delivered, register retried until it works', async () => {
    let up = false;
    const register = vi.fn(async () => {
      if (!up) throw new Error('Command timed out');
      return true;
    });
    const t = setup({ lease: { register } });
    t.own.onConnected(t.ctx);
    await vi.waitFor(() => expect(t.delivery.deliverQueued).toHaveBeenCalledTimes(1));
    expect(t.ctx.epoch).toBe(4);
    await vi.waitFor(() => expect(register.mock.calls.length).toBeGreaterThanOrEqual(3));
    up = true;
    // Recovery: registered, and queued commands are listed again.
    await vi.waitFor(() => expect(t.delivery.deliverQueued).toHaveBeenCalledTimes(2));
    expect(t.ctx.close).not.toHaveBeenCalled();
    t.own.onClosed('CP1', 'conn-1');
  });

  it('a renew that fails (Redis down) does not close the socket', async () => {
    const t = setup({ lease: { renew: vi.fn(async (): Promise<RenewResult> => { throw new Error('down'); }) } });
    t.own.onConnected(t.ctx);
    await vi.waitFor(() => expect((t.lease.renew as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(t.ctx.close).not.toHaveBeenCalled();
    t.own.onClosed('CP1', 'conn-1');
  });

  it('on close: stops the timer and releases the lease (best-effort)', async () => {
    const t = setup({ lease: { release: vi.fn(async () => { throw new Error('down'); }) } });
    t.own.onConnected(t.ctx);
    await vi.waitFor(() => expect(t.delivery.deliverQueued).toHaveBeenCalled());
    t.own.onClosed('CP1', 'conn-1');
    expect(t.lease.release).toHaveBeenCalledWith('CP1', 'conn-1');
    const renews = (t.lease.renew as ReturnType<typeof vi.fn>).mock.calls.length;
    await sleep(60);
    expect((t.lease.renew as ReturnType<typeof vi.fn>).mock.calls.length).toBe(renews);
  });

  it('a connection closed before Control answered is not registered', async () => {
    const t = setup();
    t.reporter.connected.mockImplementation(async () => {
      await t.ctx.close(1000, 'x');
      return { recorded: true as const, connectionEpoch: 4 };
    });
    t.own.onConnected(t.ctx);
    await sleep(30);
    expect(t.lease.register).not.toHaveBeenCalled();
  });

  it('wakeup calls deliver; stop releases remaining leases, stops wakeups and closes clients', async () => {
    const t = setup();
    t.own.onConnected(t.ctx);
    await vi.waitFor(() => expect(t.delivery.deliverQueued).toHaveBeenCalled());
    await t.own.onWakeup('CP1', 'cmd-1');
    expect(t.delivery.deliver).toHaveBeenCalledWith('CP1', 'cmd-1');
    await t.own.stop();
    expect(t.lease.release).toHaveBeenCalledWith('CP1', 'conn-1');
    expect(t.wakeups.stop).toHaveBeenCalled();
    expect(t.closeClients).toHaveBeenCalled();
  });
});
