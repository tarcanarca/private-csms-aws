import { telemetry } from './telemetry.js';
import { createSqsClient, SqsInboundPublisher } from '@csms/messaging';
import { createLogger } from '@csms/observability';
import { ReservationCapabilityProbe } from './capability-probe.js';
import { CommandDelivery } from './command-delivery.js';
import { loadConfig } from './config.js';
import { ConnectivityReporter } from './connectivity-reporter.js';
import { HttpControlClient } from './control-client.js';
import { OutboundCalls } from './outbound-calls.js';
import { createRedisOwnership } from './ownership.js';
import { GatewayServer, type GatewayHooks } from './server.js';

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
  capabilityMs: config.capabilityReportTimeoutMs,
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
// Commands and the capability probe share one CALL queue per station.
const calls = new OutboundCalls();
const hooks: GatewayHooks = {};
const server = new GatewayServer(config, control, publisher, logger, () => new Date(), reporter, ownership, hooks);
const delivery = new CommandDelivery(server, control, publisher, logger, {
  gatewayInstanceId: config.gatewayInstanceId,
  commandResponseTimeoutMs: config.commandResponseTimeoutMs,
  calls,
});
// The probe does not need Redis: it runs for every accepted boot (ADR 0009 D9).
// A ReserveNow waits for a probe on the current connection (ADR 0009 D10), so queued work is offered again once one succeeded.
const probe = new ReservationCapabilityProbe(server, control, logger, {
  responseTimeoutMs: config.reservationProbeTimeoutMs,
  calls,
  onObserved: (stationId) => delivery.deliverQueued(stationId),
});
hooks.onBootAccepted = (stationId, connectionId) => void probe.probe(stationId, connectionId);
ownership?.bindDelivery(delivery);
await ownership?.start();
const port = await server.start();
logger.info({ port }, 'gateway listening');

async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, 'draining');
  await server.stop();
  await telemetry.shutdown();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
