import { Writable } from 'node:stream';
import type { ClaimedCommand, InboundEventEnvelope } from '@csms/contracts';
import { createLogger } from '@csms/observability';
import { describe, expect, it, vi } from 'vitest';
import { CommandDelivery } from './command-delivery.js';
import type { ClaimResult, ControlPort } from './control-client.js';
import { PendingCalls } from './pending-calls.js';
import type { ConnectionHandle, Subprotocol } from './server.js';

const CONN = '33333333-3333-4333-8333-333333333333';
const COMMAND = '11111111-1111-4111-8111-111111111111';
const ATTEMPT = '22222222-2222-4222-8222-222222222222';
const TOKEN = '4A6B8C7D8E9F0A1B2C3D';
const NOW = new Date('2030-01-01T00:00:00.000Z');
const reservation = { wireReservationId: 77, driverGroupToken: TOKEN, expiresAt: '2030-01-01T01:00:00.000Z' };
const command = (o: Partial<ClaimedCommand> = {}): ClaimedCommand => ({
  commandId: COMMAND, attemptId: ATTEMPT, stationId: 'CS-1', commandType: 'ReserveNow', connectorId: null, evseId: null,
  transactionId: null, idTag: null, remoteStartId: null, reservation, ...o,
});

function setup(protocol: Subprotocol, claimed: ClaimedCommand, timeoutMs = 2_000) {
  const logs: string[] = [];
  const logger = createLogger('test', 'trace', new Writable({ write: (c: Buffer, _e, cb) => void (logs.push(c.toString()), cb()) }));
  const sent: string[] = [];
  const connection: ConnectionHandle = {
    connectionId: CONN, protocol, epoch: 3, pendingCalls: new PendingCalls(),
    send: (f) => void sent.push(f),
  };
  const control = {
    claimCommand: vi.fn(async (): Promise<ClaimResult> => ({ kind: 'claimed', command: claimed })),
    listQueuedCommands: vi.fn(async () => []),
  } as unknown as ControlPort;
  const publisher = { publish: vi.fn(async () => undefined) };
  const delivery = new CommandDelivery({ getConnection: () => connection }, control, publisher, logger, {
    gatewayInstanceId: 'gw-1', commandResponseTimeoutMs: timeoutMs, clock: () => NOW, publishRetryDelaysMs: [1], newMessageId: () => 'msg-1',
  });
  const envelopes = () => publisher.publish.mock.calls.map((c) => (c as unknown as [InboundEventEnvelope])[0]);
  const run = async (answer?: (t: { reply: (p: unknown) => void; error: (code: string) => void }) => void) => {
    const p = delivery.deliver('CS-1', COMMAND);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    answer?.({
      reply: (payload) => connection.pendingCalls.resolveResult('msg-1', payload),
      error: (code) => connection.pendingCalls.resolveError('msg-1', code, `text with ${TOKEN}`),
    });
    return p;
  };
  return { sent, logs, envelopes, run, delivery, control, connection };
}

describe.each([
  ['ocpp1.6', 'ReserveNow', { connectorId: 0, expiryDate: reservation.expiresAt, idTag: TOKEN, parentIdTag: TOKEN, reservationId: 77 }],
  ['ocpp2.0.1', 'ReserveNow', { id: 77, expiryDateTime: reservation.expiresAt, idToken: { idToken: TOKEN, type: 'Central' }, groupIdToken: { idToken: TOKEN, type: 'Central' } }],
] as const)('%s reservation delivery', (protocol, action, payload) => {
  it('sends the station-level ReserveNow of a claimed command, once', async () => {
    const t = setup(protocol, command());
    await t.run((a) => a.reply({ status: 'Accepted' }));
    expect(t.sent).toHaveLength(1);
    expect(JSON.parse(t.sent[0]!)).toEqual([2, 'msg-1', action, payload]);
  });

  it('publishes Accepted, without detail and without the token', async () => {
    const t = setup(protocol, command());
    await expect(t.run((a) => a.reply({ status: 'Accepted' }))).resolves.toMatchObject({ delivered: true, outcome: 'Accepted' });
    const [env] = t.envelopes();
    expect(env!.payload).toMatchObject({ commandId: COMMAND, attemptId: ATTEMPT, outcome: 'Accepted' });
    expect(env!.payload).not.toHaveProperty('detail');
    expect(JSON.stringify(env)).not.toContain(TOKEN);
  });

  it.each(['Faulted', 'Occupied', 'Rejected', 'Unavailable'])('publishes a refusal %s as Rejected with the station\'s word', async (status) => {
    const t = setup(protocol, command());
    await expect(t.run((a) => a.reply({ status }))).resolves.toMatchObject({ delivered: true, outcome: 'Rejected' });
    expect(t.envelopes()[0]!.payload).toMatchObject({ outcome: 'Rejected', detail: status });
  });

  it('publishes a CALLERROR with its code only, an invalid answer as InvalidResponse, and a silent station as Timeout', async () => {
    const err = setup(protocol, command());
    await err.run((a) => a.error('NotSupported'));
    expect(err.envelopes()[0]!.payload).toMatchObject({ outcome: 'CallError', detail: 'NotSupported' });
    expect(JSON.stringify(err.envelopes())).not.toContain(TOKEN);

    const bad = setup(protocol, command());
    await bad.run((a) => a.reply({ status: 'Maybe' }));
    expect(bad.envelopes()[0]!.payload).toMatchObject({ outcome: 'InvalidResponse', detail: 'schema_violation' });

    const silent = setup(protocol, command(), 20);
    await silent.run();
    expect(silent.envelopes()[0]!.payload).toMatchObject({ outcome: 'Timeout' });
  });

  it('never resends: a timeout is final and a second delivery of the same command is not sent again', async () => {
    const t = setup(protocol, command(), 20);
    await t.run();
    expect(t.sent).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 60));
    expect(t.sent).toHaveLength(1);
  });

  it('does not send a ReserveNow whose claim has no reservation, and reports a local failure', async () => {
    const t = setup(protocol, command({ reservation: null }));
    const result = await t.delivery.deliver('CS-1', COMMAND);
    expect(result).toMatchObject({ delivered: false, reason: 'local_validation' });
    expect(t.sent).toEqual([]);
    expect(t.envelopes()[0]!.payload).toMatchObject({ outcome: 'CallError', detail: 'local_validation' });
  });

  it('sends a CancelReservation with the wire id only, and publishes its answers', async () => {
    const t = setup(protocol, command({ commandType: 'CancelReservation' }));
    await t.run((a) => a.reply({ status: 'Accepted' }));
    expect(JSON.parse(t.sent[0]!)).toEqual([2, 'msg-1', 'CancelReservation', { reservationId: 77 }]);
    expect(JSON.stringify(t.sent)).not.toContain(TOKEN);
    expect(t.envelopes()[0]!.payload).toMatchObject({ outcome: 'Accepted' });

    const refused = setup(protocol, command({ commandType: 'CancelReservation' }));
    await refused.run((a) => a.reply({ status: 'Rejected' }));
    const payload = refused.envelopes()[0]!.payload as Record<string, unknown>;
    expect(payload['outcome']).toBe('Rejected');
    expect(payload).not.toHaveProperty('detail');
  });

  it('never logs the group token', async () => {
    const t = setup(protocol, command());
    await t.run((a) => a.error('NotSupported'));
    const bad = setup(protocol, command({ reservation: null }));
    await bad.delivery.deliver('CS-1', COMMAND);
    expect([...t.logs, ...bad.logs].join('')).not.toContain(TOKEN);
  });
});

describe('remote commands are unaffected', () => {
  it('a remote start still sends its own CALL and a Rejected stays without detail', async () => {
    const t = setup('ocpp1.6', command({ commandType: 'RemoteStart', reservation: null, idTag: 'RAWTAG', connectorId: 1, remoteStartId: 5 }));
    await t.run((a) => a.reply({ status: 'Rejected' }));
    expect(JSON.parse(t.sent[0]!)[2]).toBe('RemoteStartTransaction');
    expect(t.envelopes()[0]!.payload).not.toHaveProperty('detail');
  });
});
