import type { ConnectivityResult } from '@csms/contracts';
import type { Logger } from '@csms/observability';
import type { Redis } from 'ioredis';
import type { GatewayConfig } from './config.js';
import type { ConnectionContext, ConnectionLifecycle } from './server.js';
import { LeaseManager, type RenewResult } from './lease.js';
import { leaseConflicts, leaseRenewFailures } from './metrics.js';
import { closeRedis, createRedisClient, throttledWarn } from './redis-client.js';
import { WakeupSubscriber } from './wakeup.js';

const CLOSE_SUPERSEDED = 4000;

/** What ownership needs from the reporter: the answer to the `connected` report, and the disconnect. */
export interface OwnershipReporter {
  connected(stationId: string, connectionId: string): Promise<ConnectivityResult | null>;
}
export interface LeasePort {
  register(stationId: string, gatewayInstanceId: string, connectionId: string, epoch: number): Promise<boolean>;
  renew(stationId: string, connectionId: string): Promise<RenewResult>;
  release(stationId: string, connectionId: string): Promise<boolean>;
}
/** What ownership needs from CommandDelivery. */
export interface DeliveryPort {
  deliver(stationId: string, commandId: string): Promise<unknown>;
  deliverQueued(stationId: string): Promise<unknown>;
}
export interface WakeupPort {
  start(): Promise<void>;
  stop(): Promise<void>;
}
export interface OwnershipOptions {
  gatewayInstanceId: string;
  renewMs: number;
  /** Retry pause after a failed register or renew: starts here, doubles, capped at `renewMs`. */
  retryBaseMs?: number;
}

interface Owned {
  ctx: ConnectionContext;
  epoch: number;
  registered: boolean;
  failures: number;
  timer: NodeJS.Timeout | undefined;
  done: boolean;
}

/**
 * Per-connection ownership flow (ADR 0008): report `connected`, take the epoch Control issued, register the Redis
 * lease, keep it renewed, then deliver commands that queued while the station was away.
 *
 * Redis is a routing hint. The epoch is set even when Redis is down (the fence is in PostgreSQL), registration is
 * retried in the background, and queued commands are delivered regardless.
 */
export class GatewayOwnership implements ConnectionLifecycle {
  private delivery: DeliveryPort | undefined;
  private readonly owned = new Map<string, Owned>(); // by connectionId
  private readonly warn;
  private readonly retryBaseMs: number;
  constructor(
    private readonly reporter: OwnershipReporter,
    private readonly leases: LeasePort,
    private readonly wakeups: WakeupPort,
    private readonly logger: Logger,
    private readonly opts: OwnershipOptions,
    private readonly closeClients: () => Promise<void> = async () => undefined,
  ) {
    this.warn = throttledWarn(logger);
    this.retryBaseMs = opts.retryBaseMs ?? 1_000;
  }

  /** Delivery is created after the server, which takes this object; bind it before `start`. */
  bindDelivery(delivery: DeliveryPort): void {
    this.delivery = delivery;
  }
  /** Wakeup handler for the subscriber; a no-op until delivery is bound. */
  readonly onWakeup = async (stationId: string, commandId: string): Promise<void> => {
    await this.delivery?.deliver(stationId, commandId);
  };
  async start(): Promise<void> {
    await this.wakeups.start();
  }

  onConnected(ctx: ConnectionContext): void {
    this.connect(ctx).catch((err: unknown) =>
      this.logger.error({ stationId: ctx.stationId, connectionId: ctx.connectionId, err: (err as Error).message }, 'ownership flow failed'),
    );
  }

  private async connect(ctx: ConnectionContext): Promise<void> {
    const { stationId, connectionId } = ctx;
    const result = await this.reporter.connected(stationId, connectionId);
    if (!ctx.isOpen()) return;
    if (result === null || (result.connectionEpoch === undefined && !result.superseded)) {
      // Control never answered, so there is no epoch and nothing can be claimed. The next reconnect starts over.
      this.logger.warn({ stationId, connectionId }, 'no connection epoch obtained; commands wait for the next connection');
      return;
    }
    if (result.superseded || result.connectionEpoch === undefined) {
      this.logger.info({ stationId, connectionId }, 'a newer connection already owns the station, closing');
      ctx.close(CLOSE_SUPERSEDED, 'Superseded by a newer connection');
      return;
    }
    if (!ctx.setEpoch(result.connectionEpoch)) return;
    const o: Owned = { ctx, epoch: result.connectionEpoch, registered: false, failures: 0, timer: undefined, done: false };
    this.owned.set(connectionId, o);
    await this.tryRegister(o);
    if (o.done) return;
    this.schedule(o);
    // Recovery path: wakeups dropped while the station was away, or while Redis was down, never lose commands.
    await this.deliverQueued(stationId);
  }

  /** Returns false when the connection was found superseded (and closed). */
  private async tryRegister(o: Owned): Promise<boolean> {
    const { stationId, connectionId } = o.ctx;
    try {
      const written = await this.leases.register(stationId, this.opts.gatewayInstanceId, connectionId, o.epoch);
      if (!written) return this.supersede(o);
      o.registered = true;
      o.failures = 0;
      return true;
    } catch (err) {
      o.registered = false;
      o.failures++;
      leaseRenewFailures.add(1);
      this.warn('lease-register', { stationId, err: (err as Error).message }, 'lease register failed, retrying in the background');
      return true;
    }
  }
  private supersede(o: Owned): false {
    leaseConflicts.add(1);
    this.logger.info({ stationId: o.ctx.stationId, connectionId: o.ctx.connectionId }, 'lease superseded, closing');
    this.stop1(o);
    o.ctx.close(CLOSE_SUPERSEDED, 'Superseded by a newer connection');
    return false;
  }
  private stop1(o: Owned): void {
    o.done = true;
    clearTimeout(o.timer);
    this.owned.delete(o.ctx.connectionId);
  }

  private schedule(o: Owned): void {
    if (o.done) return;
    const delay = o.registered ? this.opts.renewMs : Math.min(this.retryBaseMs * 2 ** Math.max(0, o.failures - 1), this.opts.renewMs);
    o.timer = setTimeout(() => void this.tick(o), delay);
    o.timer.unref();
  }
  private async tick(o: Owned): Promise<void> {
    if (o.done) return;
    const { stationId, connectionId } = o.ctx;
    const wasRegistered = o.registered;
    const hadFailures = o.failures > 0;
    let relist = false; // the lease may have been absent or unrenewable for a while: list queued commands again
    let alive = true;
    if (!o.registered) {
      alive = await this.tryRegister(o);
    } else {
      try {
        const r = await this.leases.renew(stationId, connectionId);
        if (r === 'superseded') alive = this.supersede(o);
        else if (r === 'missing') {
          alive = await this.tryRegister(o); // expired or lost: same epoch again
          relist = o.registered;
        } else {
          o.failures = 0;
          relist = hadFailures;
        }
      } catch (err) {
        o.failures++;
        leaseRenewFailures.add(1);
        this.warn('lease-renew', { stationId, err: (err as Error).message }, 'lease renew failed');
      }
    }
    if (!alive || o.done) return;
    this.schedule(o);
    if ((!wasRegistered && o.registered) || relist) await this.deliverQueued(stationId);
  }
  private async deliverQueued(stationId: string): Promise<void> {
    try {
      await this.delivery?.deliverQueued(stationId);
    } catch (err) {
      this.logger.error({ stationId, err: (err as Error).message }, 'delivering queued commands failed');
    }
  }

  onClosed(stationId: string, connectionId: string): void {
    const o = this.owned.get(connectionId);
    if (!o) return; // never owned (superseded at connect, or no epoch)
    this.stop1(o);
    void this.release(stationId, connectionId);
  }
  private async release(stationId: string, connectionId: string): Promise<void> {
    try {
      await this.leases.release(stationId, connectionId);
    } catch (err) {
      this.warn('lease-release', { stationId, err: (err as Error).message }, 'lease release failed; it expires by TTL');
    }
  }

  /** Graceful drain: stop timers, release leases, unsubscribe, close Redis. */
  async stop(): Promise<void> {
    const remaining = [...this.owned.values()];
    for (const o of remaining) this.stop1(o);
    await Promise.allSettled(remaining.map((o) => this.release(o.ctx.stationId, o.ctx.connectionId)));
    await this.wakeups.stop();
    await this.closeClients();
  }
}

export interface CreateOwnershipOptions {
  config: GatewayConfig;
  reporter: OwnershipReporter;
  logger: Logger;
  /** Lease key prefix; tests pass their per-test prefix. */
  keyPrefix?: string;
  retryBaseMs?: number;
}

/** Builds the Redis clients, lease manager and wakeup subscriber. Call `bindDelivery` and `start` afterwards. */
export function createRedisOwnership(o: CreateOwnershipOptions): GatewayOwnership {
  const { config } = o;
  if (!config.redisUrl) throw new Error('REDIS_URL is not configured');
  const redis: Redis = createRedisClient(config.redisUrl, config.redisCommandTimeoutMs, o.logger, 'main');
  const sub: Redis = createRedisClient(config.redisUrl, config.redisCommandTimeoutMs, o.logger, 'subscriber');
  const leases = new LeaseManager(redis, { ttlMs: config.leaseTtlMs, ...(o.keyPrefix !== undefined && { keyPrefix: o.keyPrefix }) });
  const wakeups = new WakeupSubscriber(sub, config.gatewayInstanceId, (s, c) => ownership.onWakeup(s, c), o.logger);
  const ownership: GatewayOwnership = new GatewayOwnership(
    o.reporter,
    leases,
    wakeups,
    o.logger,
    { gatewayInstanceId: config.gatewayInstanceId, renewMs: config.leaseRenewMs, ...(o.retryBaseMs !== undefined && { retryBaseMs: o.retryBaseMs }) },
    async () => {
      await Promise.all([closeRedis(redis, config.redisCommandTimeoutMs), closeRedis(sub, config.redisCommandTimeoutMs)]);
    },
  );
  return ownership;
}
