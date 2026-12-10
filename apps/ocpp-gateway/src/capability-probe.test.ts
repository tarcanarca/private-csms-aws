import { Writable } from 'node:stream';
import type { ReservationCapabilityReport, ReservationCapabilityResult } from '@csms/contracts';
import { createLogger } from '@csms/observability';
import { describe, expect, it, vi } from 'vitest';
import { ReservationCapabilityProbe } from './capability-probe.js';
import { OutboundCalls } from './outbound-calls.js';
import { PendingCalls } from './pending-calls.js';
import type { ConnectionHandle, Subprotocol } from './server.js';

const CONN = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2027-01-01T10:00:00.000Z');
const ok16 = { configurationKey: [{ key: 'SupportedFeatureProfiles', readonly: true, value: 'Core,Reservation' }, { key: 'ReserveConnectorZeroSupported', readonly: true, value: 'true' }] };
const var201 = (variable: string, value: string) => ({ attributeStatus: 'Accepted', component: { name: 'ReservationCtrlr' }, variable: { name: variable }, attributeValue: value });
const ok201 = { getVariableResult: [var201('Available', 'true'), var201('Enabled', 'true'), var201('NonEvseSpecific', 'true')] };

function setup(opts: { protocol?: Subprotocol; open?: boolean; report?: (r: ReservationCapabilityReport) => Promise<ReservationCapabilityResult>; timeoutMs?: number; onObserved?: (stationId: string, connectionId: string) => Promise<unknown> } = {}) {
  const logs: string[] = [];
  const logger = createLogger('test', 'trace', new Writable({ write: (c: Buffer, _e, cb) => void (logs.push(c.toString()), cb()) }));
  const sent: string[] = [];
  let open = opts.open ?? true;
  const connection: ConnectionHandle = {
    connectionId: CONN,
    protocol: opts.protocol ?? 'ocpp1.6',
    epoch: 3,
    pendingCalls: new PendingCalls(),
    send: (f) => {
      if (!open) throw new Error('Socket is not open');
      sent.push(f);
    },
  };
  let local: ConnectionHandle | undefined = connection;
  const reports: ReservationCapabilityReport[] = [];
  const reporter = {
    reportReservationCapability: vi.fn(async (_s: string, r: ReservationCapabilityReport) => {
      reports.push(r);
      return opts.report ? opts.report(r) : { recorded: true as const, applied: true };
    }),
  };
  const calls = new OutboundCalls();
  const probe = new ReservationCapabilityProbe({ getConnection: () => local }, reporter, logger, {
    responseTimeoutMs: opts.timeoutMs ?? 1_000, clock: () => NOW, newMessageId: () => 'p-1', calls, ...(opts.onObserved && { onObserved: opts.onObserved }),
  });
  return {
    probe, reporter, reports, sent, logs, calls, connection,
    reply: (payload: unknown) => connection.pendingCalls.resolveResult('p-1', payload),
    drop: () => void (local = undefined),
    close: () => void (open = false),
  };
}
const answered = async (t: ReturnType<typeof setup>, payload: unknown) => {
  const done = t.probe.probe('CS-1', CONN);
  await vi.waitFor(() => expect(t.sent).toHaveLength(1));
  t.reply(payload);
  await done;
};

describe('ReservationCapabilityProbe', () => {
  it('sends GetConfiguration to a 1.6 station and reports what it found', async () => {
    const t = setup();
    await answered(t, ok16);
    expect(JSON.parse(t.sent[0]!)).toEqual([2, 'p-1', 'GetConfiguration', { key: ['SupportedFeatureProfiles', 'ReserveConnectorZeroSupported'] }]);
    expect(t.reports).toEqual([
      {
        connectionId: CONN, ocppVersion: '1.6', ocppMessageId: 'p-1', probedAt: NOW.toISOString(),
        result: { outcome: 'Observed', observation: { support: 'Supported', enabled: null, evidence: { reservationProfile: 'listed', connectorZero: 'true' } } },
      },
    ]);
  });
  it('sends GetVariables to a 2.0.1 station and reports what it found', async () => {
    const t = setup({ protocol: 'ocpp2.0.1' });
    await answered(t, ok201);
    const frame = JSON.parse(t.sent[0]!) as unknown[];
    expect(frame.slice(0, 3)).toEqual([2, 'p-1', 'GetVariables']);
    expect(t.reports[0]).toMatchObject({ ocppVersion: '2.0.1', result: { outcome: 'Observed', observation: { support: 'Supported', enabled: true } } });
  });
  it.each([
    ['a CALLERROR', (t: ReturnType<typeof setup>) => t.connection.pendingCalls.resolveError('p-1', 'NotImplemented', 'no'), 'call_error'],
    ['a response that breaks the schema', (t: ReturnType<typeof setup>) => t.reply({ configurationKey: 'nope' }), 'invalid_response'],
    ['a lost connection', (t: ReturnType<typeof setup>) => t.connection.pendingCalls.failAll('connection_lost'), 'connection_lost'],
  ])('reports %s as a failed probe', async (_name, act, failure) => {
    const t = setup();
    const done = t.probe.probe('CS-1', CONN);
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    act(t);
    await done;
    expect(t.reports[0]!.result).toEqual({ outcome: 'Failed', failure });
  });
  it('reports a silent station as a timeout, and a refused write as not_sent', async () => {
    const silent = setup({ timeoutMs: 20 });
    await silent.probe.probe('CS-1', CONN);
    expect(silent.reports[0]!.result).toEqual({ outcome: 'Failed', failure: 'timeout' });
    const closed = setup({ open: false });
    await closed.probe.probe('CS-1', CONN);
    expect(closed.reports[0]!.result).toEqual({ outcome: 'Failed', failure: 'not_sent' });
  });
  it('sends nothing and reports nothing when the connection is gone or was replaced', async () => {
    const gone = setup();
    gone.drop();
    await gone.probe.probe('CS-1', CONN);
    const replaced = setup();
    await replaced.probe.probe('CS-1', '99999999-9999-4999-8999-999999999999');
    for (const t of [gone, replaced]) {
      expect(t.sent).toEqual([]);
      expect(t.reporter.reportReservationCapability).not.toHaveBeenCalled();
    }
  });
  it('never throws, and logs a warning, when Control cannot be reached', async () => {
    const t = setup({ report: async () => { throw new Error('Control down'); } });
    await answered(t, ok16);
    expect(t.logs.join('')).toContain('probe failed');
  });
  it('waits for a remote command on the same station, and a later command waits until the probe CALL is answered', async () => {
    const t = setup({ timeoutMs: 1_000 });
    const events: string[] = [];
    let releaseCommand!: () => void;
    const command = t.calls.serialize('CS-1', () => new Promise<void>((r) => (releaseCommand = r))).then(() => events.push('command done'));
    const probing = t.probe.probe('CS-1', CONN);
    await new Promise((r) => setTimeout(r, 20));
    expect(t.sent).toEqual([]); // queued behind the command
    releaseCommand();
    await command;
    await vi.waitFor(() => expect(t.sent).toHaveLength(1));
    // Queued while the probe CALL is outstanding: it may only start once that CALL is settled.
    const next = t.calls.serialize('CS-1', async () => void events.push(`next command starts with ${t.connection.pendingCalls.size} pending, ${t.sent.length} sent`));
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual(['command done']);
    t.reply(ok16);
    await Promise.all([probing, next]);
    expect(events).toEqual(['command done', 'next command starts with 0 pending, 1 sent']);
  });
  it('never logs a request or response payload', async () => {
    const t = setup();
    await answered(t, { configurationKey: [{ key: 'SupportedFeatureProfiles', readonly: true, value: 'SECRETVALUE,Reservation' }, { key: 'ReserveConnectorZeroSupported', readonly: true, value: 'true' }] });
    expect(t.logs.join('')).not.toMatch(/SECRETVALUE|SupportedFeatureProfiles/);
  });
});

describe('ReservationCapabilityProbe offers waiting work after an observation (ADR 0009 D10)', () => {
  it('calls onObserved with the station and connection once Control recorded an observed result', async () => {
    const onObserved = vi.fn(async () => undefined);
    const t = setup({ onObserved });
    await answered(t, ok16);
    expect(onObserved).toHaveBeenCalledExactlyOnceWith('CS-1', CONN);
    expect(t.reporter.reportReservationCapability.mock.invocationCallOrder[0]!).toBeLessThan(onObserved.mock.invocationCallOrder[0]!);
  });
  it('does not call it for a failed probe, a gone connection or a failed report', async () => {
    const failed = vi.fn(async () => undefined);
    const t1 = setup({ onObserved: failed, timeoutMs: 20 });
    await t1.probe.probe('CS-1', CONN); // nobody answers: timeout
    const gone = vi.fn(async () => undefined);
    const t2 = setup({ onObserved: gone });
    t2.drop();
    await t2.probe.probe('CS-1', CONN);
    const unreported = vi.fn(async () => undefined);
    const t3 = setup({ onObserved: unreported, report: async () => { throw new Error('control down'); } });
    await answered(t3, ok16);
    expect(failed).not.toHaveBeenCalled();
    expect(gone).not.toHaveBeenCalled();
    expect(unreported).not.toHaveBeenCalled();
  });
  it('never throws when onObserved fails, and only logs it', async () => {
    const t = setup({ onObserved: async () => { throw new Error('listing failed'); } });
    await expect(answered(t, ok16)).resolves.toBeUndefined();
    expect(t.logs.join('')).toContain('could not be offered');
  });
  it('works without onObserved', async () => {
    await expect(answered(setup(), ok16)).resolves.toBeUndefined();
  });
});
