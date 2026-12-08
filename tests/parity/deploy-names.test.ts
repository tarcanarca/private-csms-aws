/**
 * The coordinator's ECR repository and ECS service (`comm-recon-coordinator`) differ from its directory under apps/
 * (`command-reconciliation-coordinator`). The Dockerfile starts `apps/${APP}/dist/main.js`, so a matrix entry that passes
 * the repository name as APP builds an image that cannot start. This test keeps CI, the deploy script and Terraform in
 * line with the app directories.
 */
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const root = (p: string) => new URL(`../../${p}`, import.meta.url);
function matrixEntries(job: string): { app: string; dir: string }[] {
  const ci = read('.github/workflows/ci.yml');
  const start = ci.indexOf(`\n  ${job}:`);
  if (start < 0) throw new Error(`job ${job} missing in ci.yml`);
  const next = ci.slice(start + 1).search(/\n {2}[a-z-]+:\n/);
  const body = next < 0 ? ci.slice(start) : ci.slice(start, start + 1 + next);
  return [...body.matchAll(/- \{ app: ([\w-]+), dir: ([\w-]+) \}/g)].map((m) => ({ app: m[1]!, dir: m[2]! }));
}
describe('deployable names (ci.yml, deploy scripts, Terraform)', () => {
  const images = matrixEntries('images');
  const publish = matrixEntries('publish');
  it('builds and publishes the same four apps', () => {
    expect(images).toHaveLength(4);
    expect(publish).toEqual(images);
  });
  it('passes the app directory, not the repository name, as the Dockerfile build arg', () => {
    const ci = read('.github/workflows/ci.yml');
    expect(ci).not.toContain('build-args: APP=${{ matrix.app }}');
    expect(ci.match(/build-args: APP=\$\{\{ matrix\.dir \}\}/g)).toHaveLength(2);
    for (const { dir } of images) expect(existsSync(root(`apps/${dir}/package.json`)), `apps/${dir}`).toBe(true);
  });
  it('uses each repository name for an ECR repository and an ECS service', () => {
    const tf = read('infrastructure/terraform/environments/dev/main.tf');
    const ecr = /aws_ecr_repository" "app" \{\s*for_each\s*=\s*toset\(\[([^\]]+)\]\)/.exec(tf)?.[1] ?? '';
    const services = /ECS_SERVICES="\$\{ECS_SERVICES:-([^}]+)\}"/.exec(read('scripts/lib/dev-common.sh'))?.[1]?.split(' ') ?? [];
    const deploy = read('scripts/deploy-dev.sh');
    for (const { app } of images) {
      expect(ecr, `ECR repository ${app}`).toContain(`"${app}"`);
      expect(services, `ECS_SERVICES ${app}`).toContain(app);
      expect(deploy, `deploy-dev.sh ${app}`).toContain(`="${app}"`);
    }
  });
});
