import { telemetry } from './telemetry.js';
import type { SQSClient } from '@aws-sdk/client-sqs';
import { assertRedrivePolicy, createSqsClient, QueueConsumer, readLease, WakeupPublisher } from '@csms/messaging';
import { createLogger } from '@csms/observability';
import { createPool, registerPoolMetrics } from '@csms/persistence';
import { loadConfig } from './config.js';
import { Coordinator } from './coordinator.js';
import { HttpControlClient } from './control-client.js';
import { HealthServer } from './health.js';
import { createJobHandler } from './job-handler.js';
import { OutboxPublisher } from './outbox-publisher.js';
import { createRedis } from './redis.js';
import { registerLoopMetrics } from './loop.js';
import { ReconcileRunner } from './reconcile.js';
import { SummaryGauges } from './summary-gauges.js';
import { SweepRunner } from './sweep.js';

/**
 * TODO: read maxReceiveCount from infrastructure/config/command-queue.json once the shared file exists (E1).
 * Until then it equals the inbound queue's value.
 */
const EXPECTED_MAX_RECEIVE_COUNT = 5;
const REDIS_COMMAND_TIMEOUT_MS = 1_000;

const config = loadConfig();
const logger = createLogger('comm-recon-coordinator') // level from LOG_LEVEL;
const sqs: SQSClient = createSqsClient({ region: config.awsRegion, ...(config.sqsEndpoint && { endpoint: config.sqsEndpoint }) });
const control = new HttpControlClient(config.controlBaseUrl, config.internalApiToken, config.controlTimeoutMs);
const health = new HealthServer();

try {
  const redrive = await assertRedrivePolicy(sqs, config.commandQueueUrl);
  if (redrive.maxReceiveCount !== EXPECTED_MAX_RECEIVE_COUNT) {
    logger.warn({ ...redrive, expected: EXPECTED_MAX_RECEIVE_COUNT }, 'command queue maxReceiveCount differs from the expected value');
  }
  logger.info({ ...redrive }, 'command queue has a dead-letter queue');
} catch (err) {
  logger.fatal({ err: (err as Error).message }, 'refusing to start');
  process.exit(1);
}

const pool = createPool(config.databaseUrl, 2); // statement_timeout 5000 ms is set by createPool
registerPoolMetrics(pool);
const loops: ConstructorParameters<typeof Coordinator>[0] = [
  {
    name: 'outbox',
    loop: new OutboxPublisher(pool, sqs, config.commandQueueUrl, logger, {
      batch: config.outboxBatch,
      pollMs: config.outboxPollMs,
      sendTimeoutMs: config.outboxSendTimeoutMs,
    }),
  },
  { name: 'sweep', loop: new SweepRunner(control, logger, config.sweepIntervalMs) },
];
// The single emitter of the P0 gauges (ADR 0010 D5), and the heartbeat of every loop.
registerLoopMetrics();
const gauges = new SummaryGauges(control, logger, config.summaryIntervalMs);
gauges.register();
loops.push({ name: 'summary', loop: gauges });
// Control's incident detectors (ADR 0010 D8): detect and record, never change a session.
loops.push({ name: 'reconcile', loop: new ReconcileRunner(control, logger, config.reconcileIntervalMs) });
const closers: Array<() => Promise<void>> = [];

const redis = createRedis(config.redisUrl, REDIS_COMMAND_TIMEOUT_MS, logger);
const wakeups = new WakeupPublisher(redis);
const handler = createJobHandler({
  control,
  leases: { read: (stationId) => readLease(redis, stationId) },
  wakeups,
  logger,
});
loops.push({ name: 'jobs', loop: new QueueConsumer(sqs, handler, logger, { queueUrl: config.commandQueueUrl }) });
closers.push(async () => {
  await redis.quit().catch(() => redis.disconnect());
});
closers.push(() => pool.end());
closers.push(() => health.close());

const coordinator = new Coordinator(loops, health, closers, logger);
await health.listen(config.port);
coordinator.start();
logger.info({ loops: loops.map((l) => l.name), port: config.port }, 'command reconciliation coordinator started');

async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, 'stopping: draining loops');
  await coordinator.stop();
  await telemetry.shutdown();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
