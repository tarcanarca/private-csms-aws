/**
 * Environment parity rule E1 (docs/ENVIRONMENTS.md): every emulated or non-production command-work queue (Coordinator
 * jobs, ADR 0008) uses the production queue configuration from infrastructure/config/command-queue.json.
 * This test fails when one copy drifts.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const cfg = JSON.parse(read('infrastructure/config/command-queue.json')) as Record<string, number>;
const seconds = (block: string, key: string): number => {
  const m = new RegExp(`${key}\\s*=\\s*(\\d+)\\s*seconds`).exec(block);
  if (!m) throw new Error(`${key} missing in the command-work queue block of elasticmq.conf`);
  return Number(m[1]);
};
describe('command-work queue configuration parity (rule E1)', () => {
  it('local ElasticMQ queue matches production', () => {
    const conf = read('infrastructure/local/elasticmq.conf');
    const start = conf.indexOf('csms-local-command-work {');
    expect(start).toBeGreaterThan(-1);
    const block = conf.slice(start);
    expect(seconds(block, 'defaultVisibilityTimeout')).toBe(cfg['visibilityTimeoutSeconds']);
    expect(seconds(block, 'receiveMessageWait')).toBe(cfg['receiveWaitTimeSeconds']);
    expect(Number(/maxReceiveCount\s*=\s*(\d+)/.exec(block)?.[1])).toBe(cfg['maxReceiveCount']);
    expect(block).toMatch(/deadLettersQueue\s*\{\s*name\s*=\s*"csms-local-command-work-dlq"/);
    expect(block).toMatch(/csms-local-command-work-dlq\s*\{\s*\}/);
    expect(conf).toMatch(/Message retention/);
    expect(conf).toMatch(/SSE-SQS/);
  });
  it('Terraform passes every setting from the shared file to the queue module', () => {
    const main = read('infrastructure/terraform/environments/dev/main.tf');
    expect(main).toContain('jsondecode(file("${path.module}/../../../config/command-queue.json"))');
    expect(main).toContain('"${local.name}-command-work"');
    const keys = Object.keys(cfg).filter((k) => !k.startsWith('$'));
    for (const key of keys) expect(main).toContain(`local.command_queue.${key}`);
  });
  it('test queues are created from the shared file with a redrive policy', () => {
    const sqs = read('tests/support/sqs.ts');
    expect(sqs).toContain('infrastructure/config/command-queue.json');
    expect(sqs).toMatch(/config\?: 'inbound' \| 'command'/);
    for (const attr of ['VisibilityTimeout', 'ReceiveMessageWaitTimeSeconds', 'MessageRetentionPeriod', 'RedrivePolicy']) {
      expect(sqs).toContain(attr);
    }
  });
  it('has the same settings as the inbound queue except where documented', () => {
    const inbound = JSON.parse(read('infrastructure/config/inbound-queue.json')) as Record<string, number>;
    for (const key of Object.keys(cfg).filter((k) => !k.startsWith('$'))) expect(cfg[key]).toBe(inbound[key]);
  });
});
