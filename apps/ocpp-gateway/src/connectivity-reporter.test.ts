import type { ConnectivityEvent, ConnectivityResult } from '@csms/contracts';
import { createLogger } from '@csms/observability';
import { describe, expect, it, vi } from 'vitest';
import { ConnectivityReporter } from './connectivity-reporter.js';
import type { ConnectivityPort } from './control-client.js';

const CONN = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

function make(
  report: ConnectivityPort['reportConnectivity'] = async () => ({ recorded: true }),
  retries: readonly number[] = [],
) {
  let now = 1_000_000;
  const port = { reportConnectivity: vi.fn(report) };
  const reporter = new ConnectivityReporter(port, createLogger('test', 'silent'), {
    throttleMs: 60_000,
    connectRetryDelaysMs: retries,
    clock: () => new Date(now),
  });
  return { port, reporter, advance: (ms: number) => (now += ms) };
}
const events = (port: { reportConnectivity: ReturnType<typeof vi.fn> }) =>
  port.reportConnectivity.mock.calls.map((c) => (c[1] as ConnectivityEvent).event);

describe('ConnectivityReporter', () => {
  it('sends connected and disconnected immediately', async () => {
    const { port, reporter } = make();
    await reporter.connected('CP1', CONN);
    await reporter.disconnected('CP1', CONN);
    expect(events(port)).toEqual(['connected', 'disconnected']);
  });

  it('throttles heartbeat reports to one per 60 s per connection', async () => {
    const { port, reporter, advance } = make();
    await reporter.connected('CP1', CONN); // counts as the first report
    await reporter.seen('CP1', CONN);
    advance(59_999);
    await reporter.seen('CP1', CONN);
    expect(events(port)).toEqual(['connected']);
    advance(1);
    await reporter.seen('CP1', CONN);
    await reporter.seen('CP1', CONN);
    expect(events(port)).toEqual(['connected', 'heartbeat']);
  });

  it('throttles each connection independently', async () => {
    const { port, reporter } = make();
    await reporter.connected('CP1', CONN);
    await reporter.seen('CP1', OTHER);
    expect(events(port)).toEqual(['connected', 'heartbeat']);
  });

  it('never throws when Control is down, and does not retry on every frame', async () => {
    const { port, reporter, advance } = make(async () => {
      throw new Error('ECONNREFUSED');
    });
    await expect(reporter.connected('CP1', CONN)).resolves.toBeNull();
    await expect(reporter.seen('CP1', CONN)).resolves.toBeUndefined();
    await expect(reporter.disconnected('CP1', CONN)).resolves.toBeUndefined();
    advance(1_000);
    await reporter.seen('CP1', CONN); // after disconnect the throttle state is reset
    await reporter.seen('CP1', CONN);
    expect(port.reportConnectivity).toHaveBeenCalledTimes(3) // connected, disconnected, one heartbeat after the reset;
  });

  it('sends reports for one connection in order even when an earlier one is slow', async () => {
    const delivered: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { reporter } = make(async (_id, e) => {
      if (e.event === 'connected') await gate;
      delivered.push(e.event);
      return { recorded: true };
    });
    const c = reporter.connected('CP1', CONN);
    const d = reporter.disconnected('CP1', CONN);
    release();
    await Promise.all([c, d]);
    expect(delivered).toEqual(['connected', 'disconnected']);
  });

  it('flush waits for reports in flight', async () => {
    let done = false;
    const { reporter } = make(async () => {
      await new Promise((r) => setTimeout(r, 20));
      done = true;
      return { recorded: true };
    });
    void reporter.disconnected('CP1', CONN);
    await reporter.flush();
    expect(done).toBe(true);
  });

  it('stamps events with the gateway clock', async () => {
    const { port, reporter } = make();
    await reporter.connected('CP1', CONN);
    expect(port.reportConnectivity).toHaveBeenCalledWith('CP1', {
      event: 'connected',
      connectionId: CONN,
      at: new Date(1_000_000).toISOString(),
    });
  });
  it('returns the result of the connected report (epoch, superseded)', async () => {
    const result: ConnectivityResult = { recorded: true, connectionEpoch: 7 };
    const { reporter } = make(async () => result);
    await expect(reporter.connected('CP1', CONN)).resolves.toEqual(result);
    const sup = make(async () => ({ recorded: true, superseded: true }));
    await expect(sup.reporter.connected('CP1', CONN)).resolves.toEqual({ recorded: true, superseded: true });
  });
  it('retries a failed connected report after each delay, then gives up with null', async () => {
    let n = 0;
    const ok = make(async () => {
      if (++n < 3) throw new Error('down');
      return { recorded: true, connectionEpoch: 2 };
    }, [1, 1, 1]);
    await expect(ok.reporter.connected('CP1', CONN)).resolves.toEqual({ recorded: true, connectionEpoch: 2 });
    expect(ok.port.reportConnectivity).toHaveBeenCalledTimes(3);
    const down = make(async () => {
      throw new Error('down');
    }, [1, 1, 1]);
    await expect(down.reporter.connected('CP1', CONN)).resolves.toBeNull();
    expect(down.port.reportConnectivity).toHaveBeenCalledTimes(4);
  });
  it('does not retry heartbeat or disconnected reports', async () => {
    const { port, reporter, advance } = make(async () => {
      throw new Error('down');
    }, [1, 1, 1]);
    advance(120_000);
    await reporter.seen('CP1', CONN);
    await reporter.disconnected('CP1', CONN);
    expect(port.reportConnectivity).toHaveBeenCalledTimes(2);
  });
  it('stops retrying connected once the connection closed', async () => {
    const { port, reporter } = make(async () => {
      throw new Error('down');
    }, [30, 30, 30]);
    const c = reporter.connected('CP1', CONN);
    const d = reporter.disconnected('CP1', CONN);
    await Promise.all([c, d]);
    expect(port.reportConnectivity.mock.calls.length).toBeLessThanOrEqual(2); // first attempt + disconnected
  });
});
