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
  /** Without it the job consumer does not start (the other loops still run). */
  redisUrl: string | undefined;
  port: number;
  outboxPollMs: number;
  outboxBatch: number;
  outboxSendTimeoutMs: number;
  sweepIntervalMs: number;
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
export function loadConfig(env: NodeJS.ProcessEnv = process.env): CoordinatorConfig {
  const awsRegion = env['AWS_REGION'] ?? env['AWS_DEFAULT_REGION'];
  if (!awsRegion) throw new Error('Missing required environment variable AWS_REGION');
  return {
    databaseUrl: required(env, 'COORDINATOR_DATABASE_URL'),
    controlBaseUrl: required(env, 'CONTROL_BASE_URL'),
    internalApiToken: required(env, 'INTERNAL_API_TOKEN'),
    controlTimeoutMs: int(env, 'CONTROL_TIMEOUT_MS', 3_000),
    commandQueueUrl: required(env, 'COMMAND_QUEUE_URL'),
    awsRegion,
    sqsEndpoint: env['SQS_ENDPOINT'] || undefined,
    redisUrl: env['REDIS_URL'] || undefined,
    port: int(env, 'PORT', 9100, 65_535),
    outboxPollMs: int(env, 'OUTBOX_POLL_MS', 1_000),
    outboxBatch: int(env, 'OUTBOX_BATCH', 50, 1_000),
    outboxSendTimeoutMs: int(env, 'OUTBOX_SEND_TIMEOUT_MS', 3_000),
    sweepIntervalMs: int(env, 'SWEEP_INTERVAL_MS', 15_000),
  };
}
