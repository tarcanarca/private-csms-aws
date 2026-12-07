import { Redis } from 'ioredis';
import type { Logger } from '@csms/observability';

/** Logs at most one warning per `intervalMs` per message key, so a Redis outage does not flood the log. */
export function throttledWarn(logger: Logger, intervalMs = 30_000, now: () => number = Date.now) {
  const last = new Map<string, number>();
  return (key: string, fields: Record<string, unknown>, msg: string): void => {
    const t = now();
    const prev = last.get(key);
    if (prev !== undefined && t - prev < intervalMs) return;
    last.set(key, t);
    logger.warn(fields, msg);
  };
}

/**
 * A Redis client whose every command is time-bounded (`commandTimeoutMs`) and that reconnects forever. Redis is a
 * routing hint (ADR 0008): an outage must degrade quietly, never block or crash the gateway.
 */
export function createRedisClient(url: string, commandTimeoutMs: number, logger: Logger, name: string): Redis {
  const warn = throttledWarn(logger);
  const client = new Redis(url, {
    commandTimeout: commandTimeoutMs,
    connectTimeout: commandTimeoutMs,
    maxRetriesPerRequest: 1,
    retryStrategy: (times) => Math.min(times * 200, 5_000),
    lazyConnect: false,
  });
  client.on('error', (err: Error) => warn(`redis-${name}`, { err: err.message, client: name }, 'redis error'));
  return client;
}

/** quit() bounded by `timeoutMs`, then disconnect(). Never throws. */
export async function closeRedis(client: Redis, timeoutMs: number): Promise<void> {
  try {
    await Promise.race([client.quit(), new Promise((_, rej) => setTimeout(() => rej(new Error('quit timed out')), timeoutMs).unref())]);
  } catch {
    client.disconnect();
  }
}
