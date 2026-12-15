import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const base = {
  COORDINATOR_DATABASE_URL: 'postgres://csms_coordinator@db/csms',
  CONTROL_BASE_URL: 'http://control:8080',
  INTERNAL_API_TOKEN: 't',
  COMMAND_QUEUE_URL: 'http://q/command',
  AWS_REGION: 'eu-north-1',
  REDIS_URL: 'redis://r',
};
describe('loadConfig', () => {
  it('applies defaults', () => {
    const c = loadConfig(base);
    expect(c).toMatchObject({
      port: 9100,
      outboxPollMs: 1000,
      outboxBatch: 50,
      outboxSendTimeoutMs: 3000,
      sweepIntervalMs: 15000,
      controlTimeoutMs: 3000,
      redisUrl: 'redis://r',
      sqsEndpoint: undefined,
    });
  });
  it('reads overrides', () => {
    const c = loadConfig({ ...base, SQS_ENDPOINT: 'http://e', OUTBOX_BATCH: '10', PORT: '9200' });
    expect(c).toMatchObject({ redisUrl: 'redis://r', sqsEndpoint: 'http://e', outboxBatch: 10, port: 9200 });
  });
  it.each(['COORDINATOR_DATABASE_URL', 'CONTROL_BASE_URL', 'INTERNAL_API_TOKEN', 'COMMAND_QUEUE_URL', 'AWS_REGION', 'REDIS_URL'])('requires %s', (key) => {
    const env: Record<string, string> = { ...base };
    delete env[key];
    expect(() => loadConfig(env)).toThrow(key);
  });
  it.each([['OUTBOX_POLL_MS', '0'], ['OUTBOX_BATCH', 'abc'], ['SWEEP_INTERVAL_MS', '1.5'], ['PORT', '70000']])('rejects invalid %s=%s', (k, v) => {
    expect(() => loadConfig({ ...base, [k]: v })).toThrow(k);
  });
  it('rejects an outbox send timeout that could outlive idle_in_transaction_session_timeout', () => {
    expect(() => loadConfig({ ...base, OUTBOX_SEND_TIMEOUT_MS: '8000' })).toThrow(/OUTBOX_SEND_TIMEOUT_MS must be below 8000/);
    expect(loadConfig({ ...base, OUTBOX_SEND_TIMEOUT_MS: '7999' }).outboxSendTimeoutMs).toBe(7999);
  });
});

describe('reconcile interval', () => {
  it('defaults to 60 s and can be changed', () => {
    const env = { COORDINATOR_DATABASE_URL: 'postgres://x', CONTROL_BASE_URL: 'http://c', INTERNAL_API_TOKEN: 't', COMMAND_QUEUE_URL: 'http://q', AWS_REGION: 'eu-north-1', REDIS_URL: 'redis://r' };
    expect(loadConfig(env).reconcileIntervalMs).toBe(60_000);
    expect(loadConfig({ ...env, RECONCILE_INTERVAL_MS: '5000' }).reconcileIntervalMs).toBe(5_000);
    expect(() => loadConfig({ ...env, RECONCILE_INTERVAL_MS: '0' })).toThrow('RECONCILE_INTERVAL_MS');
  });
});
