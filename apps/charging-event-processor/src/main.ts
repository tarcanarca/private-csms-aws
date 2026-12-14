import { telemetry } from './telemetry.js';
import { assertRedrivePolicy, createSqsClient, QueueConsumer } from '@csms/messaging';
import { createLogger } from '@csms/observability';
import { loadConfig } from './config.js';
import { createEventHandler, HttpControlEventsClient } from './handler.js';

const logger = createLogger('charging-event-processor');
const config = loadConfig();
const sqs = createSqsClient({ region: config.awsRegion, ...(config.sqsEndpoint && { endpoint: config.sqsEndpoint }) });
const control = new HttpControlEventsClient(config.controlBaseUrl, config.internalApiToken, config.controlTimeoutMs);
const consumer = new QueueConsumer(sqs, createEventHandler(control, logger), logger, {
  queueUrl: config.queueUrl,
  waitTimeSeconds: config.waitTimeSeconds,
  batchSize: config.batchSize,
  concurrency: config.concurrency,
  backoffBaseSeconds: config.backoffBaseSeconds,
  backoffMaxSeconds: config.backoffMaxSeconds,
});

try {
  const redrive = await assertRedrivePolicy(sqs, config.queueUrl);
  logger.info({ ...redrive }, 'queue has a dead-letter queue');
} catch (err) {
  logger.fatal({ err: (err as Error).message }, 'refusing to start');
  process.exit(1);
}

consumer.start();
logger.info({ concurrency: config.concurrency }, 'event processor started');

async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, 'stopping: finishing messages in flight');
  await consumer.stop();
  await telemetry.shutdown();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
