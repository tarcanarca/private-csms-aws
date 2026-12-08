import { Redis } from 'ioredis';
import type { Logger } from '@csms/observability';
/** Time-bounded commands that reconnect forever. Redis is a routing hint (ADR 0008): an outage only makes jobs retry. */
export function createRedis(url: string, commandTimeoutMs: number, logger: Logger): Redis {
  let lastWarn = 0;
  const client = new Redis(url, {
    commandTimeout: commandTimeoutMs,
    connectTimeout: commandTimeoutMs,
    maxRetriesPerRequest: 1,
    retryStrategy: (times) => Math.min(times * 200, 5_000),
  });
  client.on('error', (err: Error) => {
    if (Date.now() - lastWarn < 30_000) return;
    lastWarn = Date.now();
    logger.warn({ err: err.message }, 'redis error');
  });
  return client;
}
