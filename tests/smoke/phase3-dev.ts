/**
 * Phase 3 smoke test (OCPP 2.0.1) against a deployed environment (dev only; see docs/TESTING.md).
 * Runs BootNotification, Authorize, StatusNotification and a TransactionEvent lifecycle (Started sync, Updated,
 * Ended async) through the public ALB, then (if the operator API is reachable) checks the session is Completed
 * and Complete with the right energy.
 *
 *   SMOKE_WS_URL=wss://<public-host>/ocpp npm run smoke:dev:201
 *
 * Env: SMOKE_WS_URL (required), SMOKE_STATION_ID (DEMO-002), SMOKE_STATION_PASSWORD (demo-<id>),
 * SMOKE_ID_TAG (DEMOTAG001), OPERATOR_BASE_URL and OPERATOR_API_TOKEN (optional, internal ALB only).
 * Uses the public demo station and tag from the seed; never point it at prod.
 */
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';

const env = (k: string, d?: string): string => {
  const v = process.env[k] ?? d;
  if (v === undefined || v === '') throw new Error(`${k} is required`);
  return v;
};
const wsBase = env('SMOKE_WS_URL').replace(/\/$/, '');
const stationId = env('SMOKE_STATION_ID', 'DEMO-002');
const password = env('SMOKE_STATION_PASSWORD', `demo-${stationId}`);
const idToken = env('SMOKE_ID_TAG', 'DEMOTAG001');
const operatorUrl = process.env['OPERATOR_BASE_URL'];
const operatorToken = process.env['OPERATOR_API_TOKEN'];
if (/prod/i.test(wsBase) || /prod/i.test(operatorUrl ?? '')) throw new Error('refusing to run against a prod-looking URL');

const ws = new WebSocket(`${wsBase}/${encodeURIComponent(stationId)}`, ['ocpp2.0.1'], {
  headers: { Authorization: 'Basic ' + Buffer.from(`${stationId}:${password}`).toString('base64') },
});
await new Promise<void>((resolve, reject) => {
  ws.once('open', () => resolve());
  ws.once('error', reject);
  ws.once('unexpected-response', (_req, res) => reject(new Error(`handshake refused: HTTP ${res.statusCode}`)));
});
if (ws.protocol !== 'ocpp2.0.1') throw new Error(`negotiated ${ws.protocol}, expected ocpp2.0.1`);

let next = 1;
const pending = new Map<string, (frame: unknown[]) => void>();
ws.on('message', (data) => {
  const frame = JSON.parse(data.toString()) as unknown[];
  pending.get(String(frame[1]))?.(frame);
});

async function call(action: string, payload: unknown): Promise<Record<string, unknown>> {
  const id = `smoke-${Date.now()}-${next++}`;
  const reply = await new Promise<unknown[]>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${action}: no reply within 15 s`)), 15_000);
    pending.set(id, (f) => {
      clearTimeout(t);
      pending.delete(id);
      resolve(f);
    });
    ws.send(JSON.stringify([2, id, action, payload]));
  });
  if (reply[0] !== 3) throw new Error(`${action}: CALLERROR ${JSON.stringify(reply.slice(2))}`);
  console.log(`ok  ${action.padEnd(18)} ${JSON.stringify(reply[2])}`);
  return reply[2] as Record<string, unknown>;
}
const expectEq = (what: string, actual: unknown, expected: unknown) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
};
const now = () => new Date().toISOString();
const meterStart = 100_000 + Math.floor(Math.random() * 100_000);
const transactionId = `smoke-${randomUUID().slice(0, 8)}`;
const energy = (wh: number, context: string) => [{ timestamp: now(), sampledValue: [{ value: wh, context, unitOfMeasure: { unit: 'Wh' } }] }];
const event = (eventType: string, seqNo: number, triggerReason: string, extra: Record<string, unknown>) => ({
  eventType, seqNo, timestamp: now(), triggerReason, evse: { id: 1, connectorId: 1 },
  transactionInfo: { transactionId, chargingState: eventType === 'Ended' ? 'Idle' : 'Charging', ...(eventType === 'Ended' && { stoppedReason: 'Local' }) },
  ...extra,
});

const boot = await call('BootNotification', { reason: 'PowerUp', chargingStation: { vendorName: 'Smoke', model: 'Phase3' } });
expectEq('boot status', boot['status'], 'Accepted');
const token = { idToken, type: 'ISO14443' };
expectEq('authorize', (await call('Authorize', { idToken: token }))['idTokenInfo'], { status: 'Accepted' });
await call('StatusNotification', { timestamp: now(), connectorStatus: 'Occupied', evseId: 1, connectorId: 1 });
const started = await call('TransactionEvent', event('Started', 0, 'Authorized', { idToken: token, meterValue: energy(meterStart, 'Transaction.Begin') }));
expectEq('started idTokenInfo', started['idTokenInfo'], { status: 'Accepted' });
await call('TransactionEvent', event('Updated', 1, 'MeterValuePeriodic', { meterValue: energy(meterStart + 500, 'Sample.Periodic') }));
await call('TransactionEvent', event('Ended', 2, 'StopAuthorized', { meterValue: energy(meterStart + 1_000, 'Transaction.End') }));
await call('StatusNotification', { timestamp: now(), connectorStatus: 'Available', evseId: 1, connectorId: 1 });
ws.close();
console.log(`transactionId ${transactionId}`);

if (operatorUrl && operatorToken) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const res = await fetch(`${operatorUrl}/api/v1/sessions?stationId=${encodeURIComponent(stationId)}&limit=20`, {
      headers: { authorization: `Bearer ${operatorToken}` },
    });
    if (!res.ok) throw new Error(`operator API: HTTP ${res.status}`);
    const { items } = (await res.json()) as { items: Array<Record<string, unknown>> };
    const s = items.find((x) => x['transactionId'] === transactionId);
    if (s?.['state'] === 'Completed') {
      expectEq('ocppVersion', s['ocppVersion'], '2.0.1');
      expectEq('completeness', s['completeness'], 'Complete');
      expectEq('energyWh', s['energyWh'], 1_000);
      console.log(`ok  session ${String(s['id'])} Completed, Complete, energyWh 1000`);
      break;
    }
    if (Date.now() > deadline) throw new Error(`session ${transactionId} not Completed within 60 s: ${JSON.stringify(s)}`);
    await new Promise((r) => setTimeout(r, 2_000));
  }
} else {
  console.log('skip operator API check (OPERATOR_BASE_URL / OPERATOR_API_TOKEN not set)');
}
console.log('Check the DLQ is empty:');
console.log('  aws sqs get-queue-attributes --profile free-csms --region eu-north-1 --queue-url "$(terraform -chdir=infrastructure/terraform/environments/dev output -raw inbound_dlq_url)" --attribute-names ApproximateNumberOfMessages');
