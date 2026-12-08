import { MIN_PEPPER_BYTES } from '@csms/domain-access';
import { DEFAULT_COMMAND_TIMINGS, type CommandTimings } from '@csms/domain-commands';
import { DEFAULT_RESERVATION_TIMINGS } from '@csms/domain-reservations';
import { DEFAULT_STATION_POLICY, type StationPolicy } from '@csms/domain-stations';

export interface ControlConfig {
  port: number;
  databaseUrl: string;
  internalApiToken: string;
  operatorApiToken: string;
  policy: StationPolicy;
  dbPoolMax: number;
  /** Secret key for HMAC of RFID tags (csms-<env>/idtag-pepper). At least 32 bytes. */
  idTagPepper: string;
  /** Remote command timings (ADR 0008). Control uses the TTL, match window and stale-dispatch threshold. */
  commandTimings: CommandTimings;
  /** How long a successful OCPP 2.0.1 Authorize stays usable as evidence for a tokenless Started (ADR 0009 D7). */
  authorizationEvidenceWindowMs: number;
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const v = env[key];
  if (!v) throw new Error(`Missing required environment variable ${key}`);
  return v;
}

function intFrom(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${key} must be a positive integer`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ControlConfig {
  const internalApiToken = required(env, 'INTERNAL_API_TOKEN');
  const operatorApiToken = required(env, 'OPERATOR_API_TOKEN');
  if (internalApiToken === operatorApiToken) {
    throw new Error('INTERNAL_API_TOKEN and OPERATOR_API_TOKEN must differ');
  }
  const idTagPepper = required(env, 'IDTAG_PEPPER');
  if (Buffer.byteLength(idTagPepper, 'utf8') < MIN_PEPPER_BYTES) {
    throw new Error(`IDTAG_PEPPER must be at least ${MIN_PEPPER_BYTES} bytes`);
  }
  const d = DEFAULT_COMMAND_TIMINGS;
  const ttlDefaultSeconds = intFrom(env, 'COMMAND_TTL_DEFAULT_SECONDS', d.ttlDefaultSeconds);
  if (ttlDefaultSeconds < d.ttlMinSeconds || ttlDefaultSeconds > d.ttlMaxSeconds) {
    throw new Error(`COMMAND_TTL_DEFAULT_SECONDS must be from ${d.ttlMinSeconds} to ${d.ttlMaxSeconds}`);
  }
  const responseTimeoutMs = intFrom(env, 'COMMAND_RESPONSE_TIMEOUT_MS', d.responseTimeoutMs);
  return {
    commandTimings: {
      ...d,
      ttlDefaultSeconds,
      responseTimeoutMs,
      matchWindowMs: intFrom(env, 'COMMAND_MATCH_WINDOW_MS', d.matchWindowMs),
      // Default follows the ADR rule: response timeout + 30 s.
      staleDispatchThresholdMs: intFrom(env, 'COMMAND_STALE_DISPATCH_MS', responseTimeoutMs + 30_000),
    },
    authorizationEvidenceWindowMs: intFrom(env, 'AUTHORIZATION_EVIDENCE_WINDOW_MS', DEFAULT_RESERVATION_TIMINGS.authorizationCorrelationMs),
    idTagPepper,
    port: intFrom(env, 'PORT', 8080),
    databaseUrl: required(env, 'DATABASE_URL'),
    internalApiToken,
    operatorApiToken,
    dbPoolMax: intFrom(env, 'DB_POOL_MAX', 10),
    policy: {
      heartbeatIntervalSeconds: intFrom(env, 'HEARTBEAT_INTERVAL_SECONDS', DEFAULT_STATION_POLICY.heartbeatIntervalSeconds),
      retryIntervalSeconds: intFrom(env, 'BOOT_RETRY_INTERVAL_SECONDS', DEFAULT_STATION_POLICY.retryIntervalSeconds),
    },
  };
}
