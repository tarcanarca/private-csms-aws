import type { AddressInfo } from 'node:net';
import { buildApp } from '@csms/charging-control';
import { Coordinator, HttpControlClient as CoordinatorControlClient, OutboxPublisher, SweepRunner, createJobHandler, createRedis } from '@csms/comm-recon-coordinator';
import { DEFAULT_COMMAND_TIMINGS, type CommandTimings } from '@csms/domain-commands';
import { DEFAULT_INCIDENT_THRESHOLDS, type IncidentThresholds } from '@csms/domain-incidents';
import { createPool, type Pool } from '@csms/persistence';
import { createLogger, type Logger } from '@csms/observability';
import { createEventHandler, HttpControlEventsClient } from '@csms/charging-event-processor';
import { PublishUnavailableError, QueueConsumer, SqsInboundPublisher, WakeupPublisher, createSqsClient, readLease, type InboundPublisher, type MessageMeta } from '@csms/messaging';
import { CommandDelivery, ConnectivityReporter, GatewayServer, HttpControlClient, OutboundCalls, ReservationCapabilityProbe, createRedisOwnership, type GatewayConfig, type GatewayHooks } from '@csms/ocpp-gateway';
import type { FastifyInstance } from 'fastify';
import { coordinatorLoginUrl } from './db.js';

export const INTERNAL_TOKEN = 'test-internal-token';
export const OPERATOR_TOKEN = 'test-operator-token';
export const TEST_PEPPER = 'test-pepper-0123456789abcdef0123456789';
const logger = createLogger('test', process.env['TEST_LOG_LEVEL'] ?? 'silent');
const defaultLogger = logger;

export function gatewayConfig(over: Partial<GatewayConfig> & { controlBaseUrl: string }): GatewayConfig {
  return {
    port: 0,
    internalApiToken: INTERNAL_TOKEN,
    authTimeoutMs: 2_000,
    bootTimeoutMs: 2_000,
    authorizeTimeoutMs: 2_000,
    startTransactionTimeoutMs: 2_000,
    transactionEventTimeoutMs: 2_000,
    connectivityTimeoutMs: 2_000,
    commandClaimTimeoutMs: 2_000,
    commandResponseTimeoutMs: 30_000,
    reservationProbeTimeoutMs: 5_000,
    capabilityReportTimeoutMs: 2_000,
    inboundQueueUrl: 'http://unused.invalid/queue',
    awsRegion: 'elasticmq',
    sqsEndpoint: undefined,
    publishTimeoutMs: 2_000,
    connectivityThrottleMs: 60_000,
    requireForwardedHttps: false,
    maxPayloadBytes: 64 * 1024,
    maxQueuedCalls: 8,
    pingIntervalMs: 60_000,
    drainTimeoutMs: 1_000,
    gatewayInstanceId: 'gw-test',
    redisUrl: undefined,
    leaseTtlMs: 90_000,
    leaseRenewMs: 30_000,
    redisCommandTimeoutMs: 1_000,
    ...over,
  };
}

export async function startControl(
  pool: Pool,
  opts: {
    logger?: Logger;
    commandTimings?: Partial<CommandTimings>;
    /** Incident thresholds; the defaults are minutes to hours, so tests that wait for one lower it. */
    incidentThresholds?: Partial<IncidentThresholds>;
    /** Creating reservations is off by default, like in production (ADR 0009 D15). */
    reservations?: { enabled?: boolean; expiryMinSeconds?: number; expiryMaxSeconds?: number };
  } = {},
): Promise<{ app: FastifyInstance; url: string }> {
  const app = buildApp({
    pool,
    logger: opts.logger ?? logger,
    config: {
      internalApiToken: INTERNAL_TOKEN,
      operatorApiToken: OPERATOR_TOKEN,
      policy: { heartbeatIntervalSeconds: 300, retryIntervalSeconds: 60 },
      idTagPepper: TEST_PEPPER,
      commandTimings: { ...DEFAULT_COMMAND_TIMINGS, ...opts.commandTimings },
      incidentThresholds: { ...DEFAULT_INCIDENT_THRESHOLDS, ...opts.incidentThresholds },
      reservationsEnabled: opts.reservations?.enabled ?? false,
      ...(opts.reservations?.expiryMinSeconds !== undefined && { reservationExpiryMinSeconds: opts.reservations.expiryMinSeconds }),
      ...(opts.reservations?.expiryMaxSeconds !== undefined && { reservationExpiryMaxSeconds: opts.reservations.expiryMaxSeconds }),
    },
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  return { app, url: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}` };
}

export async function startGateway(
  controlBaseUrl: string,
  over: Partial<GatewayConfig> = {},
  opts: {
    logger?: Logger;
    publisher?: InboundPublisher;
    /** Enables ownership (lease, wakeups, delivery on connect). `over.gatewayInstanceId`, `leaseTtlMs`, `leaseRenewMs` apply. */
    redis?: { url: string; keyPrefix?: string };
    /**
     * Runs the reservation capability probe after an accepted boot, like the real gateway. Off by default: the probe sends a
     * CALL to the station, and many tests count or await the CALLs the server sends (parity exception, rule E1).
     */
    probe?: boolean;
  } = {},
) {
  const log = opts.logger ?? logger;
  const config = gatewayConfig({ controlBaseUrl, ...over });
  const control = new HttpControlClient(controlBaseUrl, INTERNAL_TOKEN, {
    authMs: config.authTimeoutMs,
    connectivityMs: config.connectivityTimeoutMs,
    claimMs: config.commandClaimTimeoutMs,
    capabilityMs: config.capabilityReportTimeoutMs,
    bootMs: config.bootTimeoutMs,
    authorizeMs: config.authorizeTimeoutMs,
    startTransactionMs: config.startTransactionTimeoutMs,
    transactionEventMs: config.transactionEventTimeoutMs,
  });
  const publisherPort = opts.publisher ?? NO_QUEUE;
  const reporter = new ConnectivityReporter(control, log, { throttleMs: config.connectivityThrottleMs });
  const ownership = opts.redis
    ? createRedisOwnership({
        config: { ...config, redisUrl: opts.redis.url },
        reporter,
        logger: log,
        ...(opts.redis.keyPrefix !== undefined && { keyPrefix: opts.redis.keyPrefix }),
        retryBaseMs: 50,
      })
    : undefined;
  const calls = new OutboundCalls();
  const hooks: GatewayHooks = {};
  const server = new GatewayServer(config, control, publisherPort, log, () => new Date(), reporter, ownership, hooks);
  const delivery = new CommandDelivery(server, control, publisherPort, log, {
    gatewayInstanceId: config.gatewayInstanceId,
    commandResponseTimeoutMs: config.commandResponseTimeoutMs,
    publishRetryDelaysMs: [50, 100],
    calls,
  });
  if (opts.probe) {
    const probe = new ReservationCapabilityProbe(server, control, log, {
      responseTimeoutMs: config.reservationProbeTimeoutMs,
      calls,
      onObserved: (stationId) => delivery.deliverQueued(stationId),
    });
    hooks.onBootAccepted = (stationId, connectionId) => void probe.probe(stationId, connectionId);
  }
  ownership?.bindDelivery(delivery);
  await ownership?.start();
  const port = await server.start();
  return { server, port, delivery };
}

/** Publisher for tests that send no async messages: every publish fails like an unreachable queue. */
export const NO_QUEUE: InboundPublisher = {
  publish: () => Promise.reject(new PublishUnavailableError('no queue configured in this test')),
};

export function sqsPublisher(endpoint: string, queueUrl: string): InboundPublisher {
  return new SqsInboundPublisher(createSqsClient({ region: 'elasticmq', endpoint }), queueUrl, 2_000);
}

/**
 * Event Processor wired to a test queue. Parity exception (rule E1): long poll 1 s and backoff 1 s instead of
 * 20 s and 2 s to 300 s, so tests finish in seconds. These are consumer settings, not queue settings; the queue
 * itself is configured like production (tests/support/sqs.ts).
 */
export function startProcessor(
  endpoint: string,
  queueUrl: string,
  controlBaseUrl: string,
  over: { backoffBaseSeconds?: number; backoffMaxSeconds?: number; concurrency?: number } = {},
) {
  const sqs = createSqsClient({ region: 'elasticmq', endpoint });
  const consumer = new QueueConsumer(
    sqs,
    createEventHandler(new HttpControlEventsClient(controlBaseUrl, INTERNAL_TOKEN, 2_000), logger),
    logger,
    { queueUrl, waitTimeSeconds: 1, batchSize: 10, concurrency: over.concurrency ?? 4, backoffBaseSeconds: over.backoffBaseSeconds ?? 1, backoffMaxSeconds: over.backoffMaxSeconds ?? 1 },
  );
  consumer.start();
  return {
    async stop() {
      await consumer.stop();
      sqs.destroy();
    },
  };
}

export interface StartedCoordinator {
  /** The Coordinator's own pool, logged in as `csms_coordinator`. */
  pool: Pool;
  /** Every job the consumer received, in order (recorded before the handler runs). */
  jobs: Array<{ body: string; meta: MessageMeta }>;
  stop(): Promise<void>;
}
/**
 * The real Coordinator classes (OutboxPublisher, job consumer with createJobHandler, SweepRunner) in-process, wired like
 * apps/comm-recon-coordinator/src/main.ts: the database through a pool that logs in as the least-privilege
 * role `csms_coordinator`, Control over HTTP, the command-work test queue, Redis for leases and wakeups.
 * Parity exceptions (rule E1): outbox poll 100 ms and sweep interval 200 ms (production 1 s and 15 s); the job
 * consumer long-polls for 1 s and retries after 1 s (production 20 s, backoff from 2 s); leases are read through the
 * per-test Redis key prefix, which the gateway under test must also use (main.ts uses no prefix); the role has a
 * test password (coordinatorLoginUrl). The queue itself is configured like production.
 */
export async function startCoordinator(o: {
  databaseUrl: string;
  controlBaseUrl: string;
  commandQueueUrl: string;
  sqsEndpoint: string;
  redisUrl: string;
  redisKeyPrefix: string;
  outboxPollMs?: number;
  sweepIntervalMs?: number;
  /** Which loops run (default all three). A reliability test starts "the process that dies" with the outbox loop only. */
  loops?: ReadonlyArray<'outbox' | 'sweep' | 'jobs'>;
  /** Wraps the Coordinator's pool, for fault injection (faultyPool). `pool` in the result stays the real pool. */
  wrapPool?: (pool: Pool) => Pool;
  /** Defaults to the silent test logger. */
  logger?: Logger;
}): Promise<StartedCoordinator> {
  const logger = o.logger ?? defaultLogger;
  const realPool = createPool(await coordinatorLoginUrl(o.databaseUrl), 2);
  const pool = o.wrapPool ? o.wrapPool(realPool) : realPool;
  const sqs = createSqsClient({ region: 'elasticmq', endpoint: o.sqsEndpoint });
  const control = new CoordinatorControlClient(o.controlBaseUrl, INTERNAL_TOKEN, 3_000);
  const redis = createRedis(o.redisUrl, 1_000, logger);
  const jobs: StartedCoordinator['jobs'] = [];
  const inner = createJobHandler({
    control,
    leases: { read: (stationId) => readLease(redis, stationId, o.redisKeyPrefix) },
    wakeups: new WakeupPublisher(redis),
    logger,
  });
  const all: ConstructorParameters<typeof Coordinator>[0] = [
    { name: 'outbox', loop: new OutboxPublisher(pool, sqs, o.commandQueueUrl, logger, { batch: 50, pollMs: o.outboxPollMs ?? 100, sendTimeoutMs: 3_000 }) },
    { name: 'sweep', loop: new SweepRunner(control, logger, o.sweepIntervalMs ?? 200) },
    {
      name: 'jobs',
      loop: new QueueConsumer(
        sqs,
        (body, meta) => {
          jobs.push({ body, meta });
          return inner(body, meta);
        },
        logger,
        { queueUrl: o.commandQueueUrl, waitTimeSeconds: 1, backoffBaseSeconds: 1, backoffMaxSeconds: 1 },
      ),
    },
  ];
  const loops = all.filter((l) => (o.loops ?? ['outbox', 'sweep', 'jobs']).includes(l.name as 'outbox' | 'sweep' | 'jobs'));
  const coordinator = new Coordinator(
    loops,
    { ready: false, draining: false },
    [
      async () => {
        await redis.quit().catch(() => redis.disconnect());
      },
      () => realPool.end(),
      async () => sqs.destroy(),
    ],
    logger,
  );
  coordinator.start();
  return { pool: realPool, jobs, stop: () => coordinator.stop() };
}
export function operator(controlUrl: string) {
  const call = (method: string, path: string, body?: unknown, token = OPERATOR_TOKEN) =>
    fetch(controlUrl + path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  return {
    call,
    async createStation(stationId: string, registrationStatus?: string) {
      const res = await call('POST', '/api/v1/stations', { stationId, ...(registrationStatus && { registrationStatus }) });
      if (res.status !== 201) throw new Error(`createStation failed: ${res.status}`);
      return (await res.json()) as { stationId: string; password: string };
    },
    async getStation(stationId: string) {
      return (await (await call('GET', `/api/v1/stations/${stationId}`)).json()) as Record<string, unknown>;
    },
  };
}

export const BOOT_PAYLOAD = { chargePointVendor: 'ACME', chargePointModel: 'Z1', firmwareVersion: '1.2.3' };
