import { createSqsClient, SqsInboundPublisher } from '@csms/messaging';
import { createLogger } from '@csms/observability';
import { CommandDelivery } from './command-delivery.js';
import { loadConfig } from './config.js';
import { ConnectivityReporter } from './connectivity-reporter.js';
import { HttpControlClient } from './control-client.js';
import { createRedisOwnership } from './ownership.js';
import { GatewayServer } from './server.js';

const logger = createLogger('ocpp-gateway');
const config = loadConfig();
const control = new HttpControlClient(config.controlBaseUrl, config.internalApiToken, {
  authMs: config.authTimeoutMs,
  bootMs: config.bootTimeoutMs,
  authorizeMs: config.authorizeTimeoutMs,
  startTransactionMs: config.startTransactionTimeoutMs,
  transactionEventMs: config.transactionEventTimeoutMs,
  connectivityMs: config.connectivityTimeoutMs,
  claimMs: config.commandClaimTimeoutMs,
});
const publisher = new SqsInboundPublisher(
  createSqsClient({ region: config.awsRegion, ...(config.sqsEndpoint && { endpoint: config.sqsEndpoint }) }),
  config.inboundQueueUrl,
  config.publishTimeoutMs,
);
const reporter = new ConnectivityReporter(control, logger, { throttleMs: config.connectivityThrottleMs });
// Without REDIS_URL the gateway runs without ownership: no lease, no wakeups, no command delivery.
const ownership = config.redisUrl ? createRedisOwnership({ config, reporter, logger }) : undefined;
if (!ownership) logger.warn('REDIS_URL not set: running without leases, wakeups or command delivery');
const server = new GatewayServer(config, control, publisher, logger, () => new Date(), reporter, ownership);
const delivery = new CommandDelivery(server, control, publisher, logger, {
  gatewayInstanceId: config.gatewayInstanceId,
  commandResponseTimeoutMs: config.commandResponseTimeoutMs,
});
ownership?.bindDelivery(delivery);
await ownership?.start();
const port = await server.start();
logger.info({ port }, 'gateway listening');

async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, 'draining');
  await server.stop();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
