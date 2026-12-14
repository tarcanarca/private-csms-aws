/**
 * Environment parity rule E1 (docs/ENVIRONMENTS.md section 9, ADR 0010): every environment runs the same collector image
 * with the same receivers, processors and pipeline shape. Only the exporters may differ (AWS: awsxray and awsemf,
 * local: debug), and that exception is documented in the local file.
 */
import { existsSync, readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
/** The file without full-line comments, for checks about what the configuration does and not about what its comments say. */
const code = (text: string) => text.replace(/^\s*#.*$/gm, '');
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
  it('has the local and the AWS environment file, and both are checked below', () => {
    expect(environmentFiles).toEqual(['infrastructure/local/otel-collector.yaml', 'infrastructure/config/otel-collector-aws.yaml']);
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

  it('AWS sends traces to X-Ray and metrics to CloudWatch EMF; locally everything goes to the debug exporter', () => {
    const aws = parse(read('infrastructure/config/otel-collector-aws.yaml')) as { service: { pipelines: Pipelines } };
    expect(aws.service.pipelines['traces']?.exporters).toEqual(['awsxray']);
    expect(aws.service.pipelines['metrics']?.exporters).toEqual(['awsemf']);
    const local = parse(read('infrastructure/local/otel-collector.yaml')) as { service: { pipelines: Pipelines } };
    expect(local.service.pipelines['traces']?.exporters).toEqual(['debug']);
    expect(local.service.pipelines['metrics']?.exporters).toEqual(['debug']);
  });

  it('the AWS file takes its region, namespace and log group from the environment, so one file serves every environment', () => {
    const text = code(read('infrastructure/config/otel-collector-aws.yaml'));
    for (const v of ['AWS_REGION', 'CSMS_METRIC_NAMESPACE', 'CSMS_EMF_LOG_GROUP', 'OTEL_SERVICE_NAME']) expect(text).toContain('${env:' + v + '}');
    expect(text).not.toMatch(/\b153301826139\b|csms-dev|CSMS\/dev/);
  });

  describe('Terraform', () => {
    const dev = read('infrastructure/terraform/environments/dev/main.tf');
    const ecs = code(read('infrastructure/terraform/modules/ecs-service/main.tf'));

    it('reads the image from the shared file and both config files, and passes them to every ECS service', () => {
      expect(dev).toContain('config/otel-collector.json');
      expect(dev).toContain('config/otel-collector.yaml');
      expect(dev).toContain('config/otel-collector-aws.yaml');
      expect(dev).toContain('local.otel.dockerImage');
      const blocks = dev.split(/^module "/m).filter((b) => b.includes('modules/ecs-service'));
      expect(blocks).toHaveLength(4);
      for (const b of blocks) {
        for (const arg of ['telemetry_enabled', 'otel_collector_image', 'otel_shared_config', 'otel_aws_config', 'metric_namespace', 'trace_sample_ratio']) {
          expect(b, `${b.slice(0, 20)} sets ${arg}`).toMatch(new RegExp(`\\b${arg}\\s*=\\s*local\\.telemetry\\.`));
        }
      }
    });

    it('the module does not hard-code the image, and merges the shared file first and the AWS file second', () => {
      expect(ecs).not.toMatch(/aws-otel-collector/);
      expect(ecs).toMatch(/--config=env:CSMS_OTEL_SHARED_CONFIG.*--config=env:CSMS_OTEL_AWS_CONFIG/s);
    });

    it('the sidecar is not essential and the application does not wait for it', () => {
      const sidecar = /name\s*=\s*"otel-collector"[\s\S]*?essential\s*=\s*(\w+)/.exec(ecs);
      expect(sidecar?.[1]).toBe('false');
      expect(ecs).not.toMatch(/dependsOn/);
    });

    it('the task role may write traces and EMF records and nothing else for telemetry', () => {
      const policy = /data "aws_iam_policy_document" "telemetry"[\s\S]*?\n}\n/.exec(ecs)?.[0] ?? '';
      const actions = [...policy.matchAll(/"((?:xray|logs|cloudwatch|s3|sqs|secretsmanager)[^"]*)"/g)].map((m) => m[1]!);
      expect(actions.sort()).toEqual(
        ['logs:CreateLogStream', 'logs:DescribeLogStreams', 'logs:PutLogEvents', 'xray:GetSamplingRules', 'xray:GetSamplingStatisticSummaries', 'xray:GetSamplingTargets', 'xray:PutTelemetryRecords', 'xray:PutTraceSegments'].sort(),
      );
      expect(policy).not.toMatch(/"\*"\s*\]\s*\n\s*}\s*\n\s*statement\s*{\s*\n\s*sid\s*=\s*"EmfLogWrite"/); // the log write is scoped to the metrics log group
      expect(policy).toContain('aws_cloudwatch_log_group.metrics[0].arn');
    });
  });

  describe('alarms and dashboard use only the dimension sets the collector creates', () => {
    const emf = (parse(read('infrastructure/config/otel-collector-aws.yaml')) as {
      exporters: { awsemf: { metric_declarations: Array<{ dimensions: string[][]; metric_name_selectors: string[] }> } };
    }).exporters.awsemf.metric_declarations;
    const files = ['main.tf', 'dashboard.tf'].map((f) => read(`infrastructure/terraform/modules/observability/${f}`));

    /** (metric, dimension names) pairs the Terraform code asks CloudWatch for in the service namespace. */
    function used(): Array<{ metric: string; dims: string[] }> {
      const out: Array<{ metric: string; dims: string[] }> = [];
      const [main, dash] = files as [string, string];
      for (const m of main.matchAll(/metric_name\s*=\s*"(csms\.[A-Za-z_.]+)"\s*\n\s*dimensions\s*=\s*\{([^}]*)\}/g)) {
        out.push({ metric: m[1]!, dims: [...m[2]!.matchAll(/(?:"([^"]+)"|([A-Za-z_]+))\s*=/g)].map((k) => (k[1] ?? k[2])!) });
      }
      for (const m of dash.matchAll(/\[local\.ns,\s*"(csms\.[A-Za-z_.]+)"([^{\]]*)/g)) {
        const tokens = m[2]!.split(',').map((t) => t.trim().replace(/^"|"$/g, '')).filter(Boolean);
        out.push({ metric: m[1]!, dims: tokens.filter((_t, i) => i % 2 === 0) });
      }
      return out;
    }
    const sameSet = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join('|') === [...b].sort().join('|');

    it('finds the alarms and widgets it should check (so this test cannot pass by matching nothing)', () => {
      const metrics = new Set(used().map((u) => u.metric));
      for (const name of ['csms.outbox.oldest_age', 'csms.loop.last_success_timestamp', 'csms.incidents.open', 'csms.ocpp.call.total', 'csms.stations.offline', 'csms.inbound.outcome']) {
        expect(metrics.has(name), name).toBe(true);
      }
    });

    it.each(used().map((u) => [`${u.metric} {${u.dims.join(', ')}}`, u] as const))('%s is a dimension set the EMF exporter creates', (_label, u) => {
      const covered = emf.some((d) => d.metric_name_selectors.some((sel) => new RegExp(sel).test(u.metric)) && d.dimensions.some((set) => sameSet(set, u.dims)));
      expect(covered, `no metric_declarations entry makes ${u.metric} with dimensions ${u.dims.join(', ')}`).toBe(true);
    });

    it('every service metric used is documented as built in docs/OBSERVABILITY.md', () => {
      const doc = read('docs/OBSERVABILITY.md');
      for (const name of new Set(used().map((u) => u.metric))) expect(doc, name).toContain('`' + name + '`');
    });

    it('every alarm notifies the SNS topic on ALARM and on OK', () => {
      const main = files[0]!;
      const alarms = [...main.matchAll(/resource "aws_cloudwatch_metric_alarm"/g)].length;
      expect(alarms).toBeGreaterThanOrEqual(10);
      expect([...main.matchAll(/alarm_actions\s*=\s*local\.actions/g)]).toHaveLength(alarms);
      expect([...main.matchAll(/ok_actions\s*=\s*local\.actions/g)]).toHaveLength(alarms);
    });
  });
});
