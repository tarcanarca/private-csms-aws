import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
export interface GatewayConfig {
  port: number;
  controlBaseUrl: string;
  internalApiToken: string;
  authTimeoutMs: number;
  bootTimeoutMs: number;
  authorizeTimeoutMs: number;
  startTransactionTimeoutMs: number;
  /** OCPP 2.0.1 TransactionEvent Started, sync (ADR 0007 T12). */
  transactionEventTimeoutMs: number;
  connectivityTimeoutMs: number;
  /** Claim and queued-list calls to Control for outbound commands (ADR 0008). */
  commandClaimTimeoutMs: number;
  /** How long a CSMS-initiated CALL waits for the station's response (ADR 0008; also drives Control's stale-dispatch default). */
  commandResponseTimeoutMs: number;
  /** How long the post-boot reservation capability probe waits for the station (ADR 0009 D9). It can delay a remote command by at most this long. */
  reservationProbeTimeoutMs: number;
  /** Reporting a probe result to Control. */
  capabilityReportTimeoutMs: number;
  /** SQS queue for async inbound events (csms-<env>-inbound). */
  inboundQueueUrl: string;
  awsRegion: string;
  /** Local emulator only (ElasticMQ). */
  sqsEndpoint: string | undefined;
  publishTimeoutMs: number;
  /** Minimum gap between 'heartbeat' reports for one connection. */
  connectivityThrottleMs: number;
  /** Basic-auth credentials are only accepted when the ALB reports X-Forwarded-Proto: https. */
  requireForwardedHttps: boolean;
  maxPayloadBytes: number;
  maxQueuedCalls: number;
  pingIntervalMs: number;
  drainTimeoutMs: number;
  /** Unique per running gateway task; names the wakeup channel and the lease owner (ADR 0008). */
  gatewayInstanceId: string;
  /**
   * Redis for leases and wakeups. When absent the gateway runs without Redis: no lease, no wakeups, and no
   * command delivery (inbound OCPP is unaffected).
   */
  redisUrl: string | undefined;
  /** TTL of `csms:lease:{stationId}` (ADR 0008 lease TTL). */
  leaseTtlMs: number;
  /** Lease renew interval; must be well below the TTL. */
  leaseRenewMs: number;
  /** Upper bound for every Redis command; a slower Redis counts as down. */
  redisCommandTimeoutMs: number;
}

export function defaultGatewayInstanceId(): string {
  return `${hostname()}-${randomUUID().slice(0, 8)}`;
}
function int(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${key} must be a positive integer`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const controlBaseUrl = env['CONTROL_BASE_URL'];
  const internalApiToken = env['INTERNAL_API_TOKEN'];
  if (!controlBaseUrl) throw new Error('Missing required environment variable CONTROL_BASE_URL');
  if (!internalApiToken) throw new Error('Missing required environment variable INTERNAL_API_TOKEN');
  const inboundQueueUrl = env['INBOUND_QUEUE_URL'];
  if (!inboundQueueUrl) throw new Error('Missing required environment variable INBOUND_QUEUE_URL');
  const awsRegion = env['AWS_REGION'] ?? env['AWS_DEFAULT_REGION'];
  if (!awsRegion) throw new Error('Missing required environment variable AWS_REGION');
  const leaseTtlMs = int(env, 'LEASE_TTL_MS', 90_000);
  const leaseRenewMs = int(env, 'LEASE_RENEW_MS', 30_000);
  if (leaseRenewMs >= leaseTtlMs) throw new Error('LEASE_RENEW_MS must be lower than LEASE_TTL_MS');
  return {
    port: int(env, 'PORT', 9000),
    controlBaseUrl,
    internalApiToken,
    authTimeoutMs: int(env, 'AUTH_TIMEOUT_MS', 3_000),
    bootTimeoutMs: int(env, 'BOOT_TIMEOUT_MS', 5_000),
    authorizeTimeoutMs: int(env, 'AUTHORIZE_TIMEOUT_MS', 5_000),
    startTransactionTimeoutMs: int(env, 'START_TRANSACTION_TIMEOUT_MS', 5_000),
    transactionEventTimeoutMs: int(env, 'TRANSACTION_EVENT_TIMEOUT_MS', 5_000),
    connectivityTimeoutMs: int(env, 'CONNECTIVITY_TIMEOUT_MS', 2_000),
    commandClaimTimeoutMs: int(env, 'COMMAND_CLAIM_TIMEOUT_MS', 5_000),
    commandResponseTimeoutMs: int(env, 'COMMAND_RESPONSE_TIMEOUT_MS', 30_000),
    reservationProbeTimeoutMs: int(env, 'RESERVATION_PROBE_TIMEOUT_MS', 10_000),
    capabilityReportTimeoutMs: int(env, 'CAPABILITY_REPORT_TIMEOUT_MS', 3_000),
    inboundQueueUrl,
    awsRegion,
    sqsEndpoint: env['SQS_ENDPOINT'] || undefined,
    publishTimeoutMs: int(env, 'PUBLISH_TIMEOUT_MS', 3_000),
    connectivityThrottleMs: int(env, 'CONNECTIVITY_THROTTLE_MS', 60_000),
    requireForwardedHttps: env['REQUIRE_FORWARDED_HTTPS'] === 'true',
    maxPayloadBytes: int(env, 'MAX_PAYLOAD_BYTES', 64 * 1024),
    maxQueuedCalls: int(env, 'MAX_QUEUED_CALLS', 8),
    pingIntervalMs: int(env, 'PING_INTERVAL_MS', 30_000),
    drainTimeoutMs: int(env, 'DRAIN_TIMEOUT_MS', 10_000),
    gatewayInstanceId: env['GATEWAY_INSTANCE_ID'] || defaultGatewayInstanceId(),
    redisUrl: env['REDIS_URL'] || undefined,
    leaseTtlMs,
    leaseRenewMs,
    redisCommandTimeoutMs: int(env, 'REDIS_COMMAND_TIMEOUT_MS', 1_000),
  };
}
