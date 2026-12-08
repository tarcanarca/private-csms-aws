/**
 * One name per deployable: the directory under apps/ is also the Dockerfile build arg APP (`apps/${APP}/dist/main.js`),
 * the ECR repository, the ECS service and the container. A name that exists in CI but not as an app directory builds an
 * image that cannot start (MODULE_NOT_FOUND), so this test keeps CI, the deploy scripts and Terraform in line with apps/.
 */
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const root = (p: string) => new URL(`../../${p}`, import.meta.url);
function matrixApps(job: string): string[] {
  const ci = read('.github/workflows/ci.yml');
  const start = ci.indexOf(`\n  ${job}:`);
  if (start < 0) throw new Error(`job ${job} missing in ci.yml`);
  const m = /matrix: \{ app: \[([^\]]+)\] \}/.exec(ci.slice(start));
  if (!m) throw new Error(`matrix missing in job ${job}`);
  return m[1]!.split(',').map((s) => s.trim());
}
describe('deployable names (ci.yml, deploy scripts, Terraform)', () => {
  const images = matrixApps('images');
  it('builds and publishes the same four apps', () => {
    expect(images).toHaveLength(4);
    expect(matrixApps('publish')).toEqual(images);
  });
  it('every app name is a directory under apps/ and is passed as the Dockerfile build arg', () => {
    for (const app of images) expect(existsSync(root(`apps/${app}/package.json`)), `apps/${app}`).toBe(true);
    expect(read('.github/workflows/ci.yml').match(/build-args: APP=\$\{\{ matrix\.app \}\}/g)).toHaveLength(2);
  });
  it('uses each app name for an ECR repository, an ECS service and the deploy script', () => {
    const tf = read('infrastructure/terraform/environments/dev/main.tf');
    const ecr = /aws_ecr_repository" "app" \{\s*for_each\s*=\s*toset\(\[([^\]]+)\]\)/.exec(tf)?.[1] ?? '';
    const services = /ECS_SERVICES="\$\{ECS_SERVICES:-([^}]+)\}"/.exec(read('scripts/lib/dev-common.sh'))?.[1]?.split(' ') ?? [];
    const deploy = read('scripts/deploy-dev.sh');
    for (const app of images) {
      expect(ecr, `ECR repository ${app}`).toContain(`"${app}"`);
      expect(services, `ECS_SERVICES ${app}`).toContain(app);
      expect(deploy, `deploy-dev.sh ${app}`).toContain(`="${app}"`);
    }
  });
});
