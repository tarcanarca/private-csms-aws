import { COMMAND_TTL_DEFAULT_SECONDS, COMMAND_TTL_MAX_SECONDS, COMMAND_TTL_MIN_SECONDS } from '@csms/contracts';

/** Defaults from ADR 0008. Milliseconds unless the name says otherwise. */
export interface CommandTimings {
  ttlDefaultSeconds: number;
  ttlMinSeconds: number;
  ttlMaxSeconds: number;
  responseTimeoutMs: number;
  matchWindowMs: number;
  /** Dispatched longer than this without an outcome becomes Indeterminate. */
  staleDispatchThresholdMs: number;
  leaseTtlMs: number;
  leaseRenewMs: number;
  outboxPollMs: number;
  outboxBatchSize: number;
  sweepIntervalMs: number;
}

const RESPONSE_TIMEOUT_MS = 30_000;

export const DEFAULT_COMMAND_TIMINGS: CommandTimings = {
  ttlDefaultSeconds: COMMAND_TTL_DEFAULT_SECONDS,
  ttlMinSeconds: COMMAND_TTL_MIN_SECONDS,
  ttlMaxSeconds: COMMAND_TTL_MAX_SECONDS,
  responseTimeoutMs: RESPONSE_TIMEOUT_MS,
  matchWindowMs: 120_000,
  staleDispatchThresholdMs: RESPONSE_TIMEOUT_MS + 30_000,
  leaseTtlMs: 90_000,
  leaseRenewMs: 30_000,
  outboxPollMs: 1_000,
  outboxBatchSize: 50,
  sweepIntervalMs: 15_000,
};

/** Default when `requested` is undefined; RangeError when not an integer in the operator range. */
export function resolveTtlSeconds(requested?: number, timings: CommandTimings = DEFAULT_COMMAND_TIMINGS): number {
  if (requested === undefined) return timings.ttlDefaultSeconds;
  if (!Number.isInteger(requested) || requested < timings.ttlMinSeconds || requested > timings.ttlMaxSeconds) {
    throw new RangeError(`ttlSeconds must be an integer from ${timings.ttlMinSeconds} to ${timings.ttlMaxSeconds}`);
  }
  return requested;
}
