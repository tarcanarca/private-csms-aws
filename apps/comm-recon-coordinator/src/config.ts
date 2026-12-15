export interface CoordinatorConfig {
  /** Connection string of the `csms_coordinator` role (SELECT and UPDATE(published_at) on the outbox only). */
  databaseUrl: string;
  controlBaseUrl: string;
  internalApiToken: string;
  controlTimeoutMs: number;
  /** csms-<env>-command-work */
  commandQueueUrl: string;
  awsRegion: string;
  /** Local emulator only (ElasticMQ). */
  sqsEndpoint: string | undefined;
  /** Required: the job consumer reads leases and publishes wakeups through it. */
  redisUrl: string;
  port: number;
  outboxPollMs: number;
  outboxBatch: number;
  outboxSendTimeoutMs: number;
  sweepIntervalMs: number;
  /** How often the operational summary is read to refresh the P0 gauges (ADR 0010 D5). */
  summaryIntervalMs: number;
  /** How often Control's incident detectors run (ADR 0010 D8). */
  reconcileIntervalMs: number;
}
function required(env: NodeJS.ProcessEnv, key: string): string {
  const v = env[key];
  if (!v) throw new Error(`Missing required environment variable ${key}`);
  return v;
}
function int(env: NodeJS.ProcessEnv, key: string, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`${key} must be an integer between 1 and ${max}`);
  return n;
}
/**
 * The outbox transaction holds row locks while the SendMessageBatch calls run (concurrently). PostgreSQL ends a session
 * that is idle in a transaction after 10 s (idle_in_transaction_session_timeout), so the send timeout must stay below this.
 */
export const MAX_OUTBOX_SEND_TIMEOUT_MS = 8_000;
export function loadConfig(env: NodeJS.ProcessEnv = process.env): CoordinatorConfig {
  const awsRegion = env['AWS_REGION'] ?? env['AWS_DEFAULT_REGION'];
  if (!awsRegion) throw new Error('Missing required environment variable AWS_REGION');
  const outboxSendTimeoutMs = int(env, 'OUTBOX_SEND_TIMEOUT_MS', 3_000);
  if (outboxSendTimeoutMs >= MAX_OUTBOX_SEND_TIMEOUT_MS) {
    throw new Error(
      `OUTBOX_SEND_TIMEOUT_MS must be below ${MAX_OUTBOX_SEND_TIMEOUT_MS} (the outbox transaction must end before idle_in_transaction_session_timeout of 10000 ms)`,
    );
  }
  return {
    databaseUrl: required(env, 'COORDINATOR_DATABASE_URL'),
    controlBaseUrl: required(env, 'CONTROL_BASE_URL'),
    internalApiToken: required(env, 'INTERNAL_API_TOKEN'),
    controlTimeoutMs: int(env, 'CONTROL_TIMEOUT_MS', 3_000),
    commandQueueUrl: required(env, 'COMMAND_QUEUE_URL'),
    awsRegion,
    sqsEndpoint: env['SQS_ENDPOINT'] || undefined,
    redisUrl: required(env, 'REDIS_URL'),
    port: int(env, 'PORT', 9100, 65_535),
    outboxPollMs: int(env, 'OUTBOX_POLL_MS', 1_000),
    outboxBatch: int(env, 'OUTBOX_BATCH', 50, 1_000),
    outboxSendTimeoutMs,
    sweepIntervalMs: int(env, 'SWEEP_INTERVAL_MS', 15_000),
    summaryIntervalMs: int(env, 'SUMMARY_INTERVAL_MS', 30_000),
    reconcileIntervalMs: int(env, 'RECONCILE_INTERVAL_MS', 60_000),
  };
}
