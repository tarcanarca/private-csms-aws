# Delivery

How a change moves from idea to deployment, which checks run today, and which parts are still planned. This file also holds the workflow rules (section 9), which are the source of truth for the condensed copies in `.kiro/steering/` and `AGENTS.md`.

Status: describes the current pipeline plus planned delivery steps (marked as planned). Last verified: 2026-12-02 against `.github/workflows/ci.yml`, `.github/workflows/cd.yml`, `scripts/deploy-dev.sh`, `package.json` and `infrastructure/terraform/`. The `cd` workflow and the `publish` job have not run in GitHub yet; they need the one-time setup in section 3.

Related: [ENVIRONMENTS](ENVIRONMENTS.md), [TESTING](TESTING.md), [RELIABILITY](RELIABILITY.md), [architecture](architecture.md).

## 1. Pipeline today

Two workflows. Decision record: [ADR 0005](adr/0005-cd-owns-running-image.md).

### 1.1 `ci` (`.github/workflows/ci.yml`)

Triggers: push to `main` and every pull request. Default permissions: `contents: read`.

| Job | Runs on | What it runs | Notes |
|---|---|---|---|
| `node` | PR, main | `npm ci`, `npm run typecheck`, `npm run lint`, `npm run test:unit`, `npm run test:integration` | Node 22, npm cache, service containers Postgres 16 (`postgres:16-alpine`, host port 5433) and ElasticMQ (`softwaremill/elasticmq-native`, port 9324) for integration tests. |
| `terraform` | PR, main | `terraform fmt -check -recursive infrastructure/terraform`, `terraform init -backend=false`, `terraform validate` | Terraform 1.9.8. Validates `environments/dev` only. No backend, no plan, no apply. |
| `images` | PR, main | buildx build of `ocpp-gateway`, `charging-control`, `charging-event-processor` and `command-reconciliation-coordinator` for `linux/amd64`, no push | Proves every image builds for the platform ECS runs. |
| `publish` | main (push) only, after `node`, `terraform` and `images` | Builds the images (the same four) and pushes `<account>.dkr.ecr.<region>.amazonaws.com/<app>:<sha7>` | `<sha7>` is `git rev-parse --short=7 HEAD`. Skips the push when the tag already exists, because the ECR repositories are immutable. Signs in as the IAM user `csms-dev-github-actions` (repository secrets) and assumes the role `csms-dev-github-ecr-push`. Only runs for pushes to `main` (job condition). The coordinator is pushed only once its ECR repository exists: until the Phase 4 Terraform is applied, the existence check sees `RepositoryNotFoundException` or `AccessDeniedException` (the push role has no permission on a repository that does not exist) for that one app, logs a warning (`::warning::`) and skips it; the other three apps still fail on those errors. |

### 1.2 `cd` (`.github/workflows/cd.yml`)

Deploys to `dev`. Triggers:

- `workflow_run`: the `ci` workflow completed with success for a push to `main`. The run deploys the commit that passed `ci` (`head_sha`), tag `git rev-parse --short=7`.
- `workflow_dispatch` with a required `image_tag` input, run from `main`. Use it to re-deploy or roll back to any tag that is still in ECR.

Settings: GitHub environment `dev`, `concurrency: cd-dev` (one deploy at a time, no cancellation), IAM user `csms-dev-github-actions` assuming the role `csms-dev-github-deploy`. The logic is in `scripts/deploy-dev.sh`, which can also be run locally:

```sh
scripts/deploy-dev.sh --tag 3f2a9c1 --dry-run   # read-only: checks the images and services, prints the task definitions
scripts/deploy-dev.sh --tag 3f2a9c1             # deploys
```

Steps of the script, in order:

1. **Preflight.** First, the optional `command-reconciliation-coordinator` service is looked up: if it is not `ACTIVE` (or the deploy role is not yet allowed to see it, which is the case before the Phase 4 Terraform apply), the script logs `skipping coordinator: not provisioned` and the rest is the three-service deploy. All images exist in ECR for the tag. When the coordinator is provisioned but has no image for the tag (for example a rollback to a tag from before Phase 4), the script warns (`::warning::` in CI, also in the step summary), leaves the coordinator service untouched and deploys the other three; any other ECR error stops the deploy. Every `AccessDenied` taken as 'not provisioned' is a warning too. All ECS services (`ocpp-gateway`, `charging-control`, `charging-event-processor`, and the coordinator when provisioned) are `ACTIVE` with `desiredCount > 0` (a paused `dev` fails here, see [DEV-PAUSE-RESUME](DEV-PAUSE-RESUME.md)).
2. **Register.** For each service, copy the latest ACTIVE task definition revision of the family, replace only the container image, register it as a new revision.
3. **Migrate (required).** Run `node apps/charging-control/dist/migrate.js` as a one-off Fargate task on the new `charging-control` revision, with the service's network configuration. The task output is printed. The step fails unless the container exits with code 0. On failure no service is updated.
4. **Update.** `update-service` for `charging-control`, `ocpp-gateway`, `charging-event-processor` and, when provisioned, `command-reconciliation-coordinator`, in that order, with the new revisions. The desired count is not changed.
5. **Wait.** Wait until each service's new deployment reports `COMPLETED` and the services are stable. The step fails if a deployment is `FAILED` (circuit breaker rollback) or the wait times out (1200 s).

Not in `cd`: Terraform, smoke tests, production. The smoke tests (`npm run smoke:dev` for OCPP 1.6, `tests/smoke/phase2-dev.ts`; `npm run smoke:dev:201` for OCPP 2.0.1, `tests/smoke/phase3-dev.ts`) are run by hand after a deploy. Phase 3 adds no environment variable, secret or Terraform change, so it needs no rollout steps beyond a normal deploy (the migrations `0006` and `0007` run in the `cd` migration step).

## 2. Planned, not implemented

None of the following exists in the workflows or elsewhere in the repository today.

- Registry push and deploy by image digest (today: immutable tags).
- `terraform plan` on pull requests.
- `terraform apply` per environment.
- Post-deploy smoke tests against `dev` in `cd` (the script exists and is run by hand).
- Production deploy with approval (`prod` is not provisioned, see [ENVIRONMENTS](ENVIRONMENTS.md)).
- Image signing and security scans (architecture section 13, item 14).

## 3. Infrastructure provisioning

Terraform lives in `infrastructure/terraform`. Shared modules are `alb`, `database`, `ecs-service`, `network` and `queue`. Only `environments/dev` exists. State is local and not committed, because the remote backend is an open decision (`environments/dev/versions.tf`, architecture section 13 item 14).

Target flow per environment (**planned**, apply is not automated):

1. `terraform plan` for the environment, attached to the pull request for review.
2. After merge, `terraform apply` for the same environment, run by a role scoped to that environment. `dev` is applied first.
3. `prod` gets its own `environments/prod` and its own role and state. Nothing is applied to `prod` without explicit human approval.

Today, apply is run manually by a human with credentials for the target environment. **Assumption:** no other apply process exists, since none is defined in the repository.

**Who owns what in `dev`.** Terraform creates the ECS services and task definitions. After that, `cd` owns the image the services run: it registers new task definition revisions and points the services at them. `aws_ecs_service.this` ignores changes to `task_definition`, and `gateway_image`, `control_image` and `processor_image` in `terraform.tfvars` only seed the first creation ([ADR 0005](adr/0005-cd-owns-running-image.md)). Read the running image with `aws ecs describe-services --profile free-csms --cluster csms-dev --services ocpp-gateway charging-control charging-event-processor`. A `terraform apply` that changes the task definition registers a revision, and the services pick it up at the next `cd` run.

### One-time setup for CI publish and CD

GitHub authenticates with an access key of the IAM user `csms-dev-github-actions`, because the account cannot use the GitHub OIDC provider ([ADR 0005](adr/0005-cd-owns-running-image.md)). The user can only assume the two roles. The roles hold the permissions.

1. Apply `environments/dev` once, by a human. It creates the IAM user `csms-dev-github-actions`, the roles `csms-dev-github-ecr-push` and `csms-dev-github-deploy`, and their policies. The roles trust only that user.
2. Create the access key outside Terraform, so the secret never enters Terraform state: `aws iam create-access-key --profile free-csms --user-name csms-dev-github-actions`.
3. In GitHub, add repository secrets `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` with the key from step 2. Repository level, because `publish` does not use the `dev` environment.
4. Read the role ARNs: `terraform output github_ecr_push_role_arn github_deploy_role_arn`. In GitHub, add repository variables (not secrets) `AWS_REGION` (`eu-north-1`), `AWS_ACCOUNT_ID` and `AWS_ECR_PUSH_ROLE_ARN`, and `AWS_DEPLOY_ROLE_ARN` (repository or `dev` environment).
5. In GitHub, create the environment `dev` and restrict its deployment branches to `main`. With static keys, this branch rule and the job conditions are what keep other branches from deploying. Add required reviewers there if deploys should need approval.
6. Verify: merge a small change, watch `ci` (`publish` pushes both `<sha7>` tags), then `cd`. Confirm both services run `:<sha7>` and that `terraform plan` shows no service or task definition changes.

Key rotation: create a second key for the user, update both secrets, run `ci` or `cd` once, then delete the old key (`aws iam delete-access-key --profile free-csms --user-name csms-dev-github-actions --access-key-id <old>`). An IAM user has at most two keys. If a key leaks, delete it first: it can only do what the two roles allow.

### Phase 2 rollout to `dev` (one time)

Phase 2 makes Control require `IDTAG_PEPPER` and the gateway require `INBOUND_QUEUE_URL`, and adds the `charging-event-processor` service. `cd` copies the latest task definition revision, so these settings reach the services only after Terraform registers revisions that contain them. Order:

1. Merge the Phase 2 pull requests. `ci` publishes the three images for the merge commit. The automatic `cd` run fails in preflight, before any change, because the `charging-event-processor` service does not exist yet.
2. Add `processor_image = "<account>.dkr.ecr.eu-north-1.amazonaws.com/charging-event-processor:<sha7>"` to `terraform.tfvars`, with the tag from step 1.
3. `terraform plan`, then `terraform apply` in `environments/dev`. It creates the queue, DLQ, pepper secret container, ECR repository, processor service and IAM, and registers new gateway and control task definition revisions with the new settings.
4. Set the pepper (at least 32 bytes, never reused across environments): `aws secretsmanager put-secret-value --profile free-csms --region eu-north-1 --secret-id csms-dev/idtag-pepper --secret-string "$(openssl rand -hex 32)"`. Changing it later invalidates every enrolled tag.
5. Run `cd` by hand (`workflow_dispatch`) with the tag from step 1. Migrations `0002` to `0005` run first.
6. Seed demo drivers and tags if wanted (`seed.js` now needs `IDTAG_PEPPER` too), then run the smoke test: `SMOKE_WS_URL=wss://<public-host>/ocpp npm run smoke:dev`, and check that `csms-dev-inbound-dlq` is empty.

Merging a Phase 2 pull request to `main` before step 3 deploys an image whose Control cannot start without `IDTAG_PEPPER`; the circuit breaker rolls the service back and `cd` fails. The additive migrations that ran stay applied, which the previous version tolerates.

Checks for the migration step:

- No-op case: deploy with the migrations already applied. The task log shows the migrator finishing and the step exits 0.
- Failure case: with a copy of the script, change `MIGRATE_COMMAND` to a failing command and run it against `dev`. The run fails after the migration task and neither service changes.

## 4. Quality gates before merge

Automated today:

- Typecheck (`npm run typecheck`).
- Lint (`npm run lint`).
- Unit tests (`npm run test:unit`).
- Integration tests with real PostgreSQL (`npm run test:integration`).
- `terraform fmt -check` and `terraform validate` for `dev`.
- Docker image build for all four apps.

Review gates:

- At least one human approval of the pull request (W3).
- Documentation gate: R1 (reliability doc updated when behaviour changes) and W5 (mirrors updated when rules change).
- ADR gate for architectural changes (W4).

**Assumption:** branch protection on `main` that enforces the CI checks and the approval is configured in GitHub. It cannot be verified from the repository.

## 5. Deployment safety

Deployment to `dev` is automated (section 1.2). Production deployment is not. The practices are:

- **Rolling deploys.** ECS services replace tasks gradually (minimum healthy 100 percent, maximum 200 percent) with a deployment circuit breaker that rolls back a failing rollout. `cd` waits for the rollout and fails the run on rollback. Connection draining for WebSocket connections is in the gateway (`DRAIN_TIMEOUT_MS`, `stopTimeout`). Status: implemented for `dev`, not yet exercised through `cd`.
- **Migration compatibility.** Each database migration works with both the previous and the next application version (expand, then contract). Migrations are forward-only. Status: practice to follow. `cd` runs the migrations as a required one-off task before any service is updated, so the old version keeps running against the new schema during the rollout. `npm run migrate` remains the local command.
- **Rollback.** Run `cd` manually with the previous image tag. Because migrations are compatible with the previous version, rollback does not need a schema rollback. The rollback fails in preflight if that tag is no longer in ECR. Status: implemented by tag. Deploy by digest is planned (section 2).

## 6. AI-assisted development

Agents may write code, documentation and pull requests. Every pull request, including AI-assisted ones, is reviewed by a human before merge (W3). Agents do not merge, do not apply Terraform to `prod` and do not install skills without approval. Agents list unverified statements as assumptions in the PR description.

## 7. Change workflow

1. Create a new git worktree on a dedicated branch (W1).
2. Implement the change. Add an ADR if it is architectural (W4).
3. Verify with the methods given for the change, otherwise run the existing tests (W2).
4. Update `RELIABILITY.md` if retry, idempotency, locking, timeout or capacity behaviour changed (R1). Update the mirrors if a rule changed (W5).
5. Open a GitHub pull request, listing assumptions and the verification performed (W3).
6. CI runs (section 1). A human reviews.
7. Merge after approval and green checks. Remove the worktree and branch.

## 8. Testing

Test layers, commands, and the split between local and cloud tests are described in [TESTING](TESTING.md). Reliability and load evidence is recorded in [RELIABILITY](RELIABILITY.md).

## 9. Workflow rules

This section is the source of truth. The condensed copies in `.kiro/steering/` and `AGENTS.md` use the same IDs and must be updated in the same pull request (W5).

### W1. New worktree per change

- **Rule:** Each change starts in a new git worktree on a dedicated branch.
- **Rationale:** Several agents can work in parallel without interfering with each other, and each change can be reviewed, reverted or merged separately.
- **Source requirement:** 6.1

### W2. Verify before the pull request

- **Rule:** Verify the change with the methods explicitly provided for it. If none are provided, run the existing tests. Do this before opening a pull request.
- **Rationale:** A pull request should arrive with evidence that the change works, so reviewers do not spend time on broken changes.
- **Source requirement:** 6.2

### W3. Pull request and human review

- **Rule:** Open a GitHub pull request after verification. A human reviews every pull request before merge, including AI-assisted ones.
- **Rationale:** The pull request is the review and audit point, and human review keeps accountability for AI-written changes with a person.
- **Source requirement:** 6.3, 4.6

### W4. ADR for architectural changes

- **Rule:** Every architectural change gets an ADR in `docs/adr/`.
- **Rationale:** Decisions and their alternatives stay discoverable, so later changes do not undo them by accident.
- **Source requirement:** 6.4

### W5. Keep the rule copies in sync

- **Rule:** When W1 to W4, L1, L2, P1 or E1 change, update this document, the Steering_Files in `.kiro/steering/` and `AGENTS.md` in the same pull request.
- **Rationale:** Humans and agents read different files. If the copies drift, they follow different rules.
- **Source requirement:** 6.8

### R1. Reliability document stays current

- **Rule:** A change to retry, idempotency, locking, timeout or capacity behaviour updates [RELIABILITY](RELIABILITY.md) in the same pull request.
- **Rationale:** Reliability claims are only trustworthy if they track the code that produces the behaviour.
- **Source requirement:** 5.7

### E1. Environment configuration parity

- **Rule:** Non-production environments, emulators and test infrastructure use the same applicable resource configuration as production. A change to a production resource configuration is applied to every mock, emulator and non-production copy in the same pull request. Any exception is documented in the deviating configuration or code, with the reason.
- **Rationale:** Behaviour that depends on configuration, such as a dead-letter queue stopping a poison message, must be visible locally and in tests, not discovered in production. Full specification, current exceptions and checklist: [ENVIRONMENTS](ENVIRONMENTS.md) section 9.
- **Source requirement:** owner specification, 2026-12-03

### L1. Pessimistic locking for short per-station serialization

- **Rule:** Use pessimistic locking (`SELECT ... FOR UPDATE`) for short per-station serialization, such as boot handling across gateway replicas.
- **Rationale:** The operation is short and hot, so waiting on a row lock is cheaper and simpler than retrying failed optimistic updates. See the [locking ADR](adr/0002-locking-strategy.md).
- **Source requirement:** 7.4

### L2. Optimistic locking for low-contention updates

- **Rule:** Use optimistic row-version locking for low-contention updates.
- **Rationale:** Conflicts are rare, so holding no lock avoids blocking, and a rare retry is acceptable.
- **Source requirement:** 7.5

### P1. Depend on repository ports

- **Rule:** Application and domain code depend on repository ports, not on database clients.
- **Rationale:** The domain stays independent of the database and can be unit tested with in-memory fakes. See the [repository port ADR](adr/0003-repository-port.md).
- **Source requirement:** 8.3

## 10. Documentation checks

Run these by hand from the repository root before opening a documentation pull request. A scripted doc-lint in CI is a separate follow-up and does not exist yet.

**Relative links resolve.** List every relative link target, then confirm each file exists.

```sh
grep -noE '\]\((\.\./|\./)?[A-Za-z0-9_./-]+\.md(#[^)]*)?\)' README.md docs/*.md docs/adr/*.md
ls docs/adr docs
```

For each target, check the path relative to the file that contains the link, for example `test -f docs/adr/0002-locking-strategy.md`. Check anchors by finding the heading in the target file with `grep -n '^#' <file>`.

**README index coverage.** Every document in `docs/` and `docs/adr/` is listed in the README or the ADR index.

```sh
for f in docs/*.md; do grep -q "$(basename "$f")" README.md || echo "missing from README: $f"; done
for f in docs/adr/[0-9]*.md; do grep -q "$(basename "$f")" docs/adr/README.md || echo "missing from ADR index: $f"; done
```

**Rule IDs mirrored.** The IDs W1 to W5, R1, L1, L2 and P1 in this document must also appear in `.kiro/steering/` and `AGENTS.md`.

```sh
for id in W1 W2 W3 W4 W5 R1 L1 L2 P1; do
  grep -q "^### $id\." docs/DELIVERY.md || echo "$id missing in DELIVERY.md"
  grep -rq "\b$id\b" .kiro/steering AGENTS.md || echo "$id missing in steering/AGENTS.md"
done
```

**Reliability table cells filled.** No empty cells in the behaviour tables of [RELIABILITY](RELIABILITY.md). Lines with `| |` or `||` need a value or an explicit "not yet exercised".

```sh
grep -nE '\|\s*\|' docs/RELIABILITY.md
```

The measured-results table may contain the single placeholder row `_no measured results yet_` until results exist.

**Architecture sections 1 to 12 unchanged.** `docs/architecture.md` is listed in `.gitignore`, so `git diff` does not see it. Use a non-git check: record a checksum of the section 1 to 12 text before editing and compare afterwards.

```sh
awk '/^## 13\./{exit} {print}' docs/architecture.md | shasum -a 256
grep -n '^## ' docs/architecture.md | head -12
```

If the file is tracked in your branch (`git ls-files docs/architecture.md` prints a path), `git diff -- docs/architecture.md` must be empty or touch only section 13 onwards.

**Path allow-list for documentation PRs.** A documentation pull request changes only documentation paths.

```sh
git diff --name-only origin/main...HEAD | grep -vE '^(README\.md|AGENTS\.md|docs/|\.kiro/steering/|\.kiro/specs/)' && echo "unexpected paths above"
```

No output means every changed file is in the allow-list. Source, Terraform and `.github/` changes belong in a separate pull request.
