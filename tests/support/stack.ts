import type { AddressInfo } from 'node:net';
import { buildApp } from '@csms/charging-control';
import type { Pool } from '@csms/persistence';
import { createLogger, type Logger } from '@csms/observability';
import { createEventHandler, HttpControlEventsClient } from '@csms/charging-event-processor';
import { PublishUnavailableError, QueueConsumer, SqsInboundPublisher, createSqsClient, type InboundPublisher } from '@csms/messaging';
import { CommandDelivery, ConnectivityReporter, GatewayServer, HttpControlClient, createRedisOwnership, type GatewayConfig } from '@csms/ocpp-gateway';
import type { FastifyInstance } from 'fastify';

export const INTERNAL_TOKEN = 'test-internal-token';
export const OPERATOR_TOKEN = 'test-operator-token';
export const TEST_PEPPER = 'test-pepper-0123456789abcdef0123456789';
const logger = createLogger('test', process.env['TEST_LOG_LEVEL'] ?? 'silent');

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
  opts: { logger?: Logger } = {},
): Promise<{ app: FastifyInstance; url: string }> {
  const app = buildApp({
    pool,
    logger: opts.logger ?? logger,
    config: {
      internalApiToken: INTERNAL_TOKEN,
      operatorApiToken: OPERATOR_TOKEN,
      policy: { heartbeatIntervalSeconds: 300, retryIntervalSeconds: 60 },
      idTagPepper: TEST_PEPPER,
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
  } = {},
) {
  const log = opts.logger ?? logger;
  const config = gatewayConfig({ controlBaseUrl, ...over });
  const control = new HttpControlClient(controlBaseUrl, INTERNAL_TOKEN, {
    authMs: config.authTimeoutMs,
    connectivityMs: config.connectivityTimeoutMs,
    claimMs: config.commandClaimTimeoutMs,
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
  const server = new GatewayServer(config, control, publisherPort, log, () => new Date(), reporter, ownership);
  const delivery = new CommandDelivery(server, control, publisherPort, log, {
    gatewayInstanceId: config.gatewayInstanceId,
    commandResponseTimeoutMs: config.commandResponseTimeoutMs,
    publishRetryDelaysMs: [50, 100],
  });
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
