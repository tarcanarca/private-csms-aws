import type { Redis } from 'ioredis';
/**
 * Read side of the station ownership lease (ADR 0008, Redis ownership). The gateway writes it (LeaseManager in
 * apps/ocpp-gateway); the Coordinator only reads it. Key: `<prefix>csms:lease:{stationId}`, a hash
 * {gatewayInstanceId, connectionId, epoch} with a PX TTL. The braces are a Redis Cluster hash tag.
 */
export const LEASE_KEY_NAMESPACE = 'csms:lease:';
export function leaseKey(stationId: string, keyPrefix = ''): string {
  return `${keyPrefix}${LEASE_KEY_NAMESPACE}{${stationId}}`;
}
export interface Lease {
  gatewayInstanceId: string;
  connectionId: string;
  epoch: number;
}
/** For the Coordinator: who owns the station right now, or null when no lease exists. */
export async function readLease(redis: Redis, stationId: string, keyPrefix = ''): Promise<Lease | null> {
  const h = await redis.hgetall(leaseKey(stationId, keyPrefix));
  const epoch = Number(h['epoch']);
  if (!h['gatewayInstanceId'] || !h['connectionId'] || !Number.isInteger(epoch)) return null;
  return { gatewayInstanceId: h['gatewayInstanceId'], connectionId: h['connectionId'], epoch };
}
