import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createSqsClient, SqsInboundPublisher } from '@csms/messaging';
import { createLogger } from '@csms/observability';
import { CommandDelivery } from './command-delivery.js';
import { loadConfig } from './config.js';
import { ConnectivityReporter } from './connectivity-reporter.js';
import { HttpControlClient } from './control-client.js';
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
const server = new GatewayServer(
  config,
  control,
  publisher,
  logger,
  () => new Date(),
  new ConnectivityReporter(control, logger, { throttleMs: config.connectivityThrottleMs }),
);
// Not triggered yet: epoch acquisition and wakeups (Redis lease) arrive in the next task and call
// `delivery.deliver` / `deliverQueued`. Until then no CALL is ever sent.
export const delivery = new CommandDelivery(server, control, publisher, logger, {
  gatewayInstanceId: process.env['GATEWAY_INSTANCE_ID'] || `${hostname()}-${randomUUID().slice(0, 8)}`,
  commandResponseTimeoutMs: config.commandResponseTimeoutMs,
});
const port = await server.start();
logger.info({ port }, 'gateway listening');

async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, 'draining');
  await server.stop();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
