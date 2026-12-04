/**
 * Phase 2 smoke test against a deployed environment (dev only; see docs/TESTING.md).
 * Runs Boot, Authorize, StatusNotification, StartTransaction, MeterValues, StopTransaction through the
 * public ALB, then (if the operator API is reachable) checks the session is Completed with the right energy.
 *
 *   SMOKE_WS_URL=wss://<public-host>/ocpp npm run smoke:dev
 *
 * Env: SMOKE_WS_URL (required), SMOKE_STATION_ID (DEMO-001), SMOKE_STATION_PASSWORD (demo-<id>),
 * SMOKE_ID_TAG (DEMOTAG001), OPERATOR_BASE_URL and OPERATOR_API_TOKEN (optional, internal ALB only).
 * Uses the public demo station and tag from the seed; never point it at prod.
 */
import WebSocket from 'ws';

const env = (k: string, d?: string): string => {
  const v = process.env[k] ?? d;
  if (v === undefined || v === '') throw new Error(`${k} is required`);
  return v;
};
const wsBase = env('SMOKE_WS_URL').replace(/\/$/, '');
const stationId = env('SMOKE_STATION_ID', 'DEMO-001');
const password = env('SMOKE_STATION_PASSWORD', `demo-${stationId}`);
const idTag = env('SMOKE_ID_TAG', 'DEMOTAG001');
const operatorUrl = process.env['OPERATOR_BASE_URL'];
const operatorToken = process.env['OPERATOR_API_TOKEN'];
if (/prod/i.test(wsBase)) throw new Error('refusing to run against a prod-looking URL');

const ws = new WebSocket(`${wsBase}/${encodeURIComponent(stationId)}`, ['ocpp1.6'], {
  headers: { Authorization: 'Basic ' + Buffer.from(`${stationId}:${password}`).toString('base64') },
});
await new Promise<void>((resolve, reject) => {
  ws.once('open', () => resolve());
  ws.once('error', reject);
  ws.once('unexpected-response', (_req, res) => reject(new Error(`handshake refused: HTTP ${res.statusCode}`)));
});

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

const boot = await call('BootNotification', { chargePointVendor: 'Smoke', chargePointModel: 'Phase2' });
expectEq('boot status', boot['status'], 'Accepted');
expectEq('authorize', (await call('Authorize', { idTag }))['idTagInfo'], { status: 'Accepted' });
await call('StatusNotification', { connectorId: 1, errorCode: 'NoError', status: 'Preparing', timestamp: now() });
const start = await call('StartTransaction', { connectorId: 1, idTag, meterStart, timestamp: now() });
expectEq('start idTagInfo', start['idTagInfo'], { status: 'Accepted' });
const transactionId = start['transactionId'] as number;
await call('MeterValues', {
  connectorId: 1, transactionId,
  meterValue: [{ timestamp: now(), sampledValue: [{ value: String(meterStart + 500), measurand: 'Energy.Active.Import.Register', unit: 'Wh' }] }],
});
await call('StopTransaction', { transactionId, idTag, meterStop: meterStart + 1_000, timestamp: now(), reason: 'Local' });
await call('StatusNotification', { connectorId: 1, errorCode: 'NoError', status: 'Available', timestamp: now() });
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
    // The read API returns transactionId as a string for both protocol versions (ADR 0007 R1).
    const s = items.find((x) => x['transactionId'] === String(transactionId));
    if (s?.['state'] === 'Completed') {
      expectEq('energyWh', s['energyWh'], 1_000);
      console.log(`ok  session ${String(s['id'])} Completed, energyWh 1000`);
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
