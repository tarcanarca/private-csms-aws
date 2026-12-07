/**
 * Environment parity rule E1 (docs/ENVIRONMENTS.md): every emulated or non-production inbound queue uses the
 * production queue configuration from infrastructure/config/inbound-queue.json. This test fails when one copy drifts.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const cfg = JSON.parse(read('infrastructure/config/inbound-queue.json')) as Record<string, number>;

const seconds = (conf: string, key: string): number => {
  const m = new RegExp(`${key}\\s*=\\s*(\\d+)\\s*seconds`).exec(conf);
  if (!m) throw new Error(`${key} missing in elasticmq.conf`);
  return Number(m[1]);
};

describe('inbound queue configuration parity (rule E1)', () => {
  it('local ElasticMQ queue matches production', () => {
    const conf = read('infrastructure/local/elasticmq.conf');
    expect(seconds(conf, 'defaultVisibilityTimeout')).toBe(cfg['visibilityTimeoutSeconds']);
    expect(seconds(conf, 'receiveMessageWait')).toBe(cfg['receiveWaitTimeSeconds']);
    expect(Number(/maxReceiveCount\s*=\s*(\d+)/.exec(conf)?.[1])).toBe(cfg['maxReceiveCount']);
    expect(conf).toMatch(/deadLettersQueue\s*\{\s*name\s*=\s*"csms-local-inbound-dlq"/);
    expect(conf).toMatch(/csms-local-inbound-dlq\s*\{\s*\}/);
    // Settings ElasticMQ cannot emulate must be listed as documented exceptions.
    expect(conf).toMatch(/Message retention/);
    expect(conf).toMatch(/SSE-SQS/);
  });

  it('Terraform passes every setting from the shared file to the queue module', () => {
    const main = read('infrastructure/terraform/environments/dev/main.tf');
    expect(main).toContain('jsondecode(file("${path.module}/../../../config/inbound-queue.json"))');
    const keys = Object.keys(cfg).filter((k) => !k.startsWith('$'));
    for (const key of keys) expect(main).toContain(`local.inbound_queue.${key}`);
  });

  it('test queues are created from the shared file with a redrive policy', () => {
    const sqs = read('tests/support/sqs.ts');
    expect(sqs).toContain('infrastructure/config/inbound-queue.json');
    for (const attr of ['VisibilityTimeout', 'ReceiveMessageWaitTimeSeconds', 'MessageRetentionPeriod', 'RedrivePolicy']) {
      expect(sqs).toContain(attr);
    }
    // The one opt-in exception (a lower maxReceiveCount) must stay documented next to the code that allows it.
    expect(sqs).toMatch(/Parity exception \(rule E1\), opt-in per queue: `maxReceiveCount`/);
  });

  it('docker-compose mounts the local queue configuration into ElasticMQ', () => {
    expect(read('docker-compose.yml')).toContain('./infrastructure/local/elasticmq.conf:/opt/elasticmq.conf');
  });
});
