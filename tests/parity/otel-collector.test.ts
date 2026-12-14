/**
 * Environment parity rule E1 (docs/ENVIRONMENTS.md section 9, ADR 0010): every environment runs the same collector image
 * with the same receivers, processors and pipeline shape. Only the exporters may differ (AWS: awsxray and awsemf,
 * local: debug), and that exception is documented in the local file.
 */
import { existsSync, readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const shared = parse(read('infrastructure/config/otel-collector.yaml')) as {
  receivers: Record<string, unknown>;
  processors: Record<string, unknown>;
};
const cfg = JSON.parse(read('infrastructure/config/otel-collector.json')) as { dockerImage: string; otlpHttpPort: number };

type Pipelines = Record<string, { receivers: string[]; processors: string[]; exporters: string[] }>;
const environmentFiles = ['infrastructure/local/otel-collector.yaml', 'infrastructure/config/otel-collector-aws.yaml'].filter((p) =>
  existsSync(new URL(`../../${p}`, import.meta.url)),
);

describe('OpenTelemetry collector parity (rule E1)', () => {
  it('has the local environment file (the AWS file is added with the Terraform change and is then checked too)', () => {
    expect(environmentFiles).toContain('infrastructure/local/otel-collector.yaml');
  });

  it.each(environmentFiles)('%s: both pipelines use the shared receiver and processors in the shared order', (file) => {
    const env = parse(read(file)) as { service: { pipelines: Pipelines }; exporters: Record<string, unknown> };
    expect(Object.keys(env.service.pipelines).sort()).toEqual(['metrics', 'traces']);
    for (const p of Object.values(env.service.pipelines)) {
      expect(p.receivers).toEqual(['otlp']);
      expect(p.processors).toEqual(['memory_limiter', 'batch']);
      expect(p.exporters.length).toBeGreaterThan(0);
      for (const e of p.exporters) expect(env.exporters).toHaveProperty(e);
    }
    expect(Object.keys(shared.receivers)).toEqual(['otlp']);
    expect(Object.keys(shared.processors)).toEqual(['memory_limiter', 'batch']);
  });

  it('the local file documents its parity exception', () => {
    expect(read('infrastructure/local/otel-collector.yaml')).toMatch(/Parity exception \(rule E1\)/);
  });

  it('docker-compose runs the shared image, loads both config files and publishes the shared port', () => {
    const compose = read('docker-compose.yml');
    const block = /^ {2}otel-collector:\n((?: {4}.*\n|\n)+)/m.exec(compose)?.[1];
    expect(block, 'otel-collector service in docker-compose.yml').toBeDefined();
    expect(block).toContain(`image: ${cfg.dockerImage}`);
    expect(block).toContain('infrastructure/config/otel-collector.yaml');
    expect(block).toContain('infrastructure/local/otel-collector.yaml');
    expect(block).toContain(`:${cfg.otlpHttpPort}"`);
  });

  it('the shared receiver listens on the shared port', () => {
    expect(JSON.stringify(shared.receivers)).toContain(`:${cfg.otlpHttpPort}`);
  });

  it('local settings send telemetry to the collector and keep tests free of it', () => {
    const env = read('scripts/local.env');
    expect(env).toContain('TELEMETRY_ENABLED:=true');
    expect(env).toContain('OTEL_EXPORTER_OTLP_ENDPOINT');
    expect(read('package.json')).not.toMatch(/"db:up".*otel-collector/);
  });
});
