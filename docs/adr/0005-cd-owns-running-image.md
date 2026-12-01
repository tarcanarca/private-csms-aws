# ADR 0005: CD owns the running image of the dev ECS services
## Status
Accepted
## Date
**Assumption:** date to be set to the merge date of the pull request that adds this ADR (not verifiable from the repository).
## Deciders
**Assumption:** project owner; to be confirmed in pull request review. The owner chose options 1a (CD owns the image), 2a (GitHub OIDC roles created by Terraform) and 3a (wait for service stability). After OIDC proved unusable on the account, the owner chose an IAM user that can only assume the two roles, and asked to update this ADR instead of writing a new one.
## Context
Today a deployment to `dev` is manual (see [DELIVERY](../DELIVERY.md)): build and push images, write the tag into `environments/dev/terraform.tfvars` (`gateway_image`, `control_image`), run `terraform apply`, and force a new ECS deployment only if Terraform changed nothing.
Facts verified in the repository:
- `modules/ecs-service/main.tf` owns the task definition (`aws_ecs_task_definition.this`) and the service (`aws_ecs_service.this`). The service points at the task definition Terraform registered.
- ECR repositories are `IMMUTABLE` (`aws_ecr_repository.app` in `environments/dev/main.tf`).
- Terraform state is local and not committed (`environments/dev/versions.tf`, ADR 0001). A GitHub-hosted runner cannot read or write it, so a pipeline cannot run `terraform apply`.
- Database migrations are a separate one-off entrypoint (`apps/charging-control/src/migrate.ts`) and are run by hand today.
- GitHub OIDC does not work on the account. Role assumption with web identity failed with "Not authorized to perform sts:AssumeRoleWithWebIdentity" after the trust policy matched the repository's subject claim, and the AWS console shows the IAM OIDC provider feature as unavailable. **Assumption:** the cause is the account's AWS free plan. Not confirmed with AWS.
If a pipeline deployed images outside Terraform and the services kept pointing at a Terraform-registered revision, the next `terraform apply` would put the image from `terraform.tfvars` back.
## Decision
1. **CD owns the running image.** A GitHub Actions workflow (`cd`) deploys to `dev`. It does not use Terraform.
2. **Immutable tags and new revisions.** CI pushes images tagged with the short commit SHA (`git rev-parse --short=7 HEAD`) to ECR. CD copies the latest ACTIVE task definition revision of each service family, replaces only the container image, registers a new revision and updates the service to it. A re-deploy is a manual run of `cd` with an existing tag.
3. **Terraform ignores the service's task definition.** `aws_ecs_service.this` has `lifecycle { ignore_changes = [task_definition] }`. `gateway_image` and `control_image` seed the first task definition only. Terraform keeps managing everything else, including environment variables and secrets in the task definition. Because CD starts from the latest revision of the family, those changes reach the services on the next deploy.
4. **Migrations run before the services change.** CD runs `node apps/charging-control/dist/migrate.js` as a one-off ECS task on the new `charging-control` revision. If it does not exit with code 0, CD stops and no service is updated.
5. **AWS access through an IAM user that only assumes roles.** Terraform in `environments/dev` creates the IAM user `csms-dev-github-actions` and two roles that trust only that user: `csms-dev-github-ecr-push` (ECR push on the two repositories) and `csms-dev-github-deploy` (ECS deployment permissions, `iam:PassRole` limited to the services' roles). The user's only permission is `sts:AssumeRole` on those two roles. Its access key is created outside Terraform and stored as GitHub repository secrets. Pushes happen only from `main` (job condition in `ci`) and deploys only through the GitHub environment `dev`, whose deployment branches are limited to `main`. This is accepted for `dev` only. `prod` needs its own decision.
6. **Wait for stability.** CD waits for both services to be stable and fails if the final deployment is not `COMPLETED`. The ECS deployment circuit breaker (already enabled) rolls back a failing deployment.
This ADR does not change the Terraform state backend decision, the `prod` approach, the database module, or the migration entrypoint itself.
## Alternatives considered
| Alternative | Why not chosen |
|---|---|
| CD commits the new tag to `terraform.tfvars` through a bot pull request, and a human applies | Not an automatic deploy. `terraform.tfvars` is git-ignored today. Still needs a human and a laptop with the local state. |
| Run `terraform apply` in CD | Needs a remote state backend, which is an open decision. Also gives the pipeline broad permissions over all `dev` infrastructure. |
| GitHub OIDC with roles trusted per branch and environment | Preferred, and implemented first. Not usable on the account (see Context). Revisit if the account plan changes. |
| IAM user with the deployment and push policies attached directly | One less hop, but the key would hold all permissions itself and the roles would be removed. Keeping the roles keeps the permissions in one place and makes a later move back to OIDC a trust policy change. |
| `ignore_changes` on the whole task definition resource | Would also freeze environment variable and secret changes made in Terraform. Ignoring only the service's `task_definition` keeps those changes flowing. |
| Update the service with `--force-new-deployment` and a mutable tag | Mutable tags cannot be rolled back or audited, and the ECR repositories are immutable. |
## Consequences
- Terraform no longer reports or reverts the image running in the services. The running image is read from ECS (`aws ecs describe-services`), not from `terraform.tfvars`.
- If Terraform registers a task definition revision (for example after an environment variable change), the service does not use it until the next CD run.
- A new `terraform apply` is required once to create the IAM user and roles, and a human creates the access key and stores it in GitHub, before the first publish or deploy works.
- The access key is long-lived. It must be rotated by hand ([DELIVERY](../DELIVERY.md) section 3). Anyone who can change workflows on `main` or read repository secrets can use it within the two roles' permissions. AWS cannot restrict it to a branch; GitHub branch rules and job conditions do that.
- Rollback is a manual `cd` run with an older tag. It fails if that image is no longer in ECR.
- A paused `dev` (`desired_count = 0`, database stopped) cannot be deployed to. CD fails early in that case.
- A failed migration leaves unused task definition revisions registered. They are harmless.
- Follow-ups outside this ADR: a remote state backend, `terraform plan` in pull requests, post-deploy smoke tests, a `prod` deployment path with approval.
- Documents updated with this decision: `docs/DELIVERY.md`, `docs/RELIABILITY.md`, `docs/DEV-PAUSE-RESUME.md`.
## Related
- [ADR 0001: Phase 0/1 defaults and resolutions](0001-phase-0-1-decisions.md) (Terraform state backend is open)
- [ADR 0004: Single AWS account with per-environment isolation](0004-single-aws-account-environments.md)
- [Delivery](../DELIVERY.md)
- [Reliability](../RELIABILITY.md)
- [Dev pause and resume](../DEV-PAUSE-RESUME.md)
