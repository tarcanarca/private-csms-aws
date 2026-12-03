export interface ProcessorConfig {
  /** csms-<env>-inbound */
  queueUrl: string;
  awsRegion: string;
  /** Local emulator only (ElasticMQ). */
  sqsEndpoint: string | undefined;
  controlBaseUrl: string;
  internalApiToken: string;
  controlTimeoutMs: number;
  waitTimeSeconds: number;
  batchSize: number;
  concurrency: number;
  backoffBaseSeconds: number;
  backoffMaxSeconds: number;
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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ProcessorConfig {
  const awsRegion = env['AWS_REGION'] ?? env['AWS_DEFAULT_REGION'];
  if (!awsRegion) throw new Error('Missing required environment variable AWS_REGION');
  return {
    queueUrl: required(env, 'INBOUND_QUEUE_URL'),
    awsRegion,
    sqsEndpoint: env['SQS_ENDPOINT'] || undefined,
    controlBaseUrl: required(env, 'CONTROL_BASE_URL'),
    internalApiToken: required(env, 'INTERNAL_API_TOKEN'),
    controlTimeoutMs: int(env, 'CONTROL_TIMEOUT_MS', 10_000),
    waitTimeSeconds: int(env, 'SQS_WAIT_TIME_SECONDS', 20, 20),
    batchSize: int(env, 'SQS_BATCH_SIZE', 10, 10),
    concurrency: int(env, 'PROCESSOR_CONCURRENCY', 10),
    backoffBaseSeconds: int(env, 'RETRY_BACKOFF_BASE_SECONDS', 2),
    backoffMaxSeconds: int(env, 'RETRY_BACKOFF_MAX_SECONDS', 300, 43_200),
  };
}
