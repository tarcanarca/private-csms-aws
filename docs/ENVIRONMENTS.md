# Environments

Purpose: describes the environments of the CSMS platform, how they are isolated inside one AWS account, and how they are named and promoted.

Status: describes current state for `local` and `dev`, and planned state for `prod`, artifact promotion and the remote Terraform state backend.

Related: [architecture](architecture.md), [DELIVERY](DELIVERY.md), [ADR 0004: single AWS account](adr/0004-single-aws-account-environments.md).

## 1. Purpose and status

The platform has three environments: `local`, `dev` and `prod`. There is no staging environment.

- `local` exists. It runs on a developer machine with Docker Compose (`docker-compose.yml`). It does not emulate API Gateway, ALB or ECS Fargate.
- `dev` exists. It runs in real AWS and is provisioned by `infrastructure/terraform/environments/dev`. It is the only environment provisioned under `infrastructure/terraform/environments/`.
- `prod` is planned and not provisioned. There is no `infrastructure/terraform/environments/prod` yet.

## 2. Environment overview

| Environment | Where it runs | Provisioned by | Purpose | Status |
|---|---|---|---|---|
| `local` | Developer machine, Docker Compose | `docker-compose.yml`, `npm run db:up` | Development, unit and integration tests, charger harness. Only PostgreSQL runs in Compose today. | Exists |
| `dev` | AWS, shared account | Terraform `environments/dev` | Hosts dev deployments and verifies AWS integrations. Automated post-deploy tests run through the real endpoints. | Exists |
| `prod` | AWS, shared account | Terraform `environments/prod` (not created) | Isolated infrastructure built from the same reusable Terraform modules. Deployments follow successful dev verification and use safeguards. | Planned |

Rationale for having no staging environment:

- It minimizes cost.
- `dev` doubles as the cloud integration test environment.
- A staging environment may be introduced if complexity, team size or the need for production parity justify it. That would be a new architectural decision and needs an ADR.

## 3. Single AWS account

All AWS environments (`dev` and `prod`) share a single AWS account. The decision and its alternatives are in [ADR 0004](adr/0004-single-aws-account-environments.md).

Isolation inside one account relies on IAM, resource naming, secret paths and Terraform state keys, not on an account boundary. A wrong credential or policy can therefore reach the other environment, and account-level quotas are shared. The dimensions below are the mitigation.

## 4. Isolation dimensions

| Dimension | `local` | `dev` | `prod` (planned) |
|---|---|---|---|
| IAM | Not applicable. | Task roles, execution roles and the CI deploy role are specific to `dev` and scoped to resources whose names contain `csms-dev`. | Separate roles scoped to `csms-prod` resources. No role is shared with `dev`. A role that can apply `dev` cannot apply `prod`. |
| AWS resources | Docker Compose containers. | Own VPC, ECS cluster, ALBs and RDS instance, all created by `environments/dev`. | Own VPC, ECS cluster, ALBs and RDS instance, created by `environments/prod`. No security-group rules across environments. |
| Secrets | Local values in the Compose file and untracked `.env` files. | AWS Secrets Manager secrets under the `dev` name. Values are set out-of-band and never stored in Terraform state. | Secrets Manager secrets under the `prod` name, with values set out-of-band. |
| Terraform state | Not applicable. | Local state today (see section 7). Own state key once a backend exists. | Own state key and lock entry once a backend exists. |

## 5. Naming convention

`<env>` is one of `local`, `dev` or `prod`.

| Item | Pattern | Example |
|---|---|---|
| AWS resource name | `csms-<env>-<resource>` | `csms-dev-public` |
| Secret path | `/csms/<env>/<service>/<name>` | `/csms/dev/charging-control/database-url` |
| Terraform state key | `csms/<env>/terraform.tfstate` | `csms/prod/terraform.tfstate` |
| Tags | `Project=csms`, `Environment=<env>`, `ManagedBy=terraform` | Set as `default_tags` in `environments/dev/versions.tf` |

### Known gaps

The following existing `dev` resources do not follow the pattern. They are listed here and are not renamed by this document. Renaming most of them replaces the resource and needs its own change.

| Resource | Current name | Source | Pattern |
|---|---|---|---|
| ECS services, task definition families and containers | `ocpp-gateway`, `charging-control`, `charging-event-processor` | `environments/dev/main.tf`, `modules/ecs-service` | `csms-<env>-<resource>` |
| CloudWatch log groups | `/csms/ocpp-gateway`, `/csms/charging-control`, `/csms/charging-event-processor` | `modules/ecs-service` | Environment token missing |
| Task security groups, execution roles, task roles | name prefix `ocpp-gateway-...`, `charging-control-...`, `charging-event-processor-...` | `modules/ecs-service` | Environment token missing |
| ECR repositories | `ocpp-gateway`, `charging-control`, `charging-event-processor` | `environments/dev/main.tf` | Environment token missing. The repositories are not environment-specific. |
| Secrets Manager secrets | `csms-dev/internal-api-token`, `csms-dev/operator-api-token`, `csms-dev/idtag-pepper` | `environments/dev/main.tf` | `/csms/<env>/<service>/<name>`: leading slash and `<service>` segment missing |
| Secrets Manager secret for the Charging Control database URL | `csms-db/database-url` | `modules/database` | `/csms/<env>/<service>/<name>`: environment token missing, so `prod` would collide with `dev`. Its value is written by Terraform from the RDS master secret, so the URL and password are in Terraform state, contrary to section 4. |
| Terraform state | Local state, no key | `environments/dev/versions.tf` | `csms/<env>/terraform.tfstate` |

Resources that already use the `csms-dev` prefix: the ECS cluster (`csms-dev`), the inbound SQS queue and its DLQ (`csms-dev-inbound`, `csms-dev-inbound-dlq`), the public and internal ALBs (`csms-dev-public`, `csms-dev-int`), the RDS instance and subnet group (`csms-dev`), and the network resources (`csms-dev...`).

The ECS service module is shared by the environments. Once `prod` is added in the same account, its service names, log groups and IAM roles would collide with or be confused with `dev` unless the gaps above are closed first.

## 6. Artifact promotion

Status: planned. `.github/workflows/ci.yml` builds images but does not push them, and no deploy job exists.

Target flow:

1. Run local and CI tests.
2. Build an immutable artifact once from a commit and identify it by image digest.
3. Deploy that digest to `dev`.
4. Run integration and smoke tests through the real `dev` endpoints.
5. Promote the same verified digest to `prod`.
6. Run non-destructive smoke tests on `prod`.

The image is never rebuilt per environment. Environments differ only in configuration: environment variables, secrets and Terraform variables. ECR repositories already use immutable tags (`image_tag_mutability = "IMMUTABLE"`). See [DELIVERY](DELIVERY.md) for the pipeline.

## 7. Terraform structure

- `infrastructure/terraform/modules/` holds the reusable modules: `alb`, `database`, `ecs-service`, `network` and `queue`.
- `infrastructure/terraform/environments/<env>/` composes the modules with the variables of that environment. Only `dev` exists.
- Adding `prod` means adding `environments/prod` from the same modules. It does not mean forking modules for `prod`.
- State is local today. The remote state backend is undecided (architecture section 13, item 14; the comment in `environments/dev/versions.tf`). The state key convention in section 5 applies once a backend is chosen.

## Pausing `dev`
`dev` can be paused to stop hourly costs (ECS, NAT gateway, RDS) and resumed later. See [DEV-PAUSE-RESUME](DEV-PAUSE-RESUME.md).

## 8. Configuration differences

Only values found in the repository are listed.

| Setting | `local` | `dev` | `prod` | Source |
|---|---|---|---|---|
| `REQUIRE_FORWARDED_HTTPS` | Not set (disabled) | `true` | To be decided | `apps/ocpp-gateway/src/config.ts`, `environments/dev/main.tf` |
| `DRAIN_TIMEOUT_MS` (gateway) | Not set | `20000` | To be decided | `environments/dev/main.tf` |
| Database | PostgreSQL 16 container, data in tmpfs, host port 5433 | RDS, `db.t4g.micro` default, 7-day backup retention | To be decided | `docker-compose.yml`, `modules/database` |
| `db_multi_az` | Not applicable | `false` (variable default) | The variable comment says production must set `true` | `environments/dev/variables.tf` |
| RDS deletion protection and final snapshot | Not applicable | Off, follows `db_multi_az` | On when `db_multi_az` is `true` | `modules/database` |
| ALB deletion protection | Not applicable | `false` | The module comment says set `true` in prod | `modules/alb` |
| ECS desired count | Not applicable | `2` (`ecs_desired_count`) per service, `0` when `paused` | To be decided | `environments/dev` |
| Inbound queue | ElasticMQ `csms-local-inbound` + `csms-local-inbound-dlq` from `infrastructure/local/elasticmq.conf`; tests create their own pair with the same settings. Same visibility, receive wait and `maxReceiveCount` as `dev` (rule E1, section 9) | SQS `csms-dev-inbound` + `csms-dev-inbound-dlq`, SSE-SQS, visibility 60 s, `maxReceiveCount` 5, retention 4 d / 14 d | To be decided | `modules/queue`, `environments/dev/main.tf` |
| Command-work queue | ElasticMQ `csms-local-command-work` + `csms-local-command-work-dlq` from `infrastructure/local/elasticmq.conf`; tests create their own pair with `createTestQueue({ config: 'command' })`. Same visibility, receive wait and `maxReceiveCount` as `dev` (rule E1, section 9) | SQS `csms-dev-command-work` + `csms-dev-command-work-dlq`, SSE-SQS, visibility 60 s, `maxReceiveCount` 5, retention 4 d / 14 d | To be decided | `modules/queue`, `environments/dev/main.tf` |
| Redis | `redis:7.0-alpine` container, `noeviction`, host port 6380, no TLS or AUTH; tests use random key prefixes on it (rule E1, section 9) | ElastiCache `cache.t4g.micro`, one node, engine 7.1, `maxmemory-policy noeviction`, TLS in transit. Defined, not applied (ADR 0008 D6) | To be decided | `infrastructure/config/redis.json`, `modules/cache`, `docker-compose.yml` |
| Command & Reconciliation Coordinator | Node process `scripts/local.sh` starts after control, gateway and processor; health on port 9100; database login `csms_coordinator` / `csms` (given by `local.sh`); queue `csms-local-command-work`; plain `redis://` | ECS service `comm-recon-coordinator` (same module as the other workers), `desired_count` follows `paused`; database login `csms_coordinator` from secret `csms-dev/coordinator-database-url`; Redis over `rediss://`. Applied 2026-12-08 | To be decided | `environments/dev/main.tf`, `scripts/local.sh`, `scripts/local.env` |
| `IDTAG_PEPPER` | Any value of at least 32 bytes | Secret `csms-dev/idtag-pepper`, value set out of band | Its own secret; never shared with `dev` | `apps/charging-control/src/config.ts`, `environments/dev/main.tf` |
| CloudWatch log retention | Not applicable | 30 days | To be decided | `modules/ecs-service` |

### 8.1 Coordinator in `dev`: security, IAM, secret and one-off steps
Defined in `environments/dev/main.tf` (`module "coordinator"`), applied 2026-12-08. The ECS service, ECR repository, task, container and the app directory `apps/comm-recon-coordinator` share the name `comm-recon-coordinator` (Terraform name prefixes must stay short).
- **Network.** The service has no listener and no load balancer; its security group has no ingress and the same allow-all egress as the other services. It is added to the ingress of the database security group (5432), the Redis security group (6379) and the internal ALB (so it can call Control, as the gateway and processor do). Nothing else was opened.
- **IAM (task role).** `sqs:SendMessage`, `ReceiveMessage`, `DeleteMessage`, `ChangeMessageVisibility` and `GetQueueAttributes` on `csms-dev-command-work` only. No access to the inbound queue or to either dead-letter queue. The execution role reads only the two secrets below.
- **Secrets.** `csms-dev/internal-api-token` (shared with the gateway and processor) and `csms-dev/coordinator-database-url` (container only, value set out of band).
- **Redis.** `REDIS_URL` is `rediss://<primary endpoint>:6379` because the ElastiCache group has TLS in transit. The same value is now set on the gateway task definition (its `REDIS_URL` is optional in the gateway config; the old gateway image ignores it). No AUTH token (access is limited by security group), as in section 9.
- **Database role.** Migration `0009` creates `csms_coordinator` as `NOLOGIN` with `SELECT` and `UPDATE (published_at)` on `messaging.outbox_event`. The login is not created by Terraform or a migration. One-off steps, in this order, after the first `cd` run that applied migration `0009`:
  1. Create the secret container before the service needs it: `terraform apply -target=aws_secretsmanager_secret.coordinator_database_url` (or part of the full apply; the tasks then fail to start until step 3 and ECS retries).
  2. As `csms_admin` (password in the secret `database_master_secret_arn`; the database is private, so use a one-off ECS task or ECS Exec with `psql`): `ALTER ROLE csms_coordinator LOGIN PASSWORD '<generated>';`
  3. `aws secretsmanager put-secret-value --profile free-csms --region eu-north-1 --secret-id csms-dev/coordinator-database-url --secret-string 'postgres://csms_coordinator:<urlencoded password>@<database_endpoint>:5432/csms'`
  4. If the tasks already failed, `aws ecs update-service --cluster csms-dev --service comm-recon-coordinator --force-new-deployment`.
  Rotating the password repeats steps 2 to 4.
- **First deploy (done 2026-12-08).** Add `coordinator_image = ".../comm-recon-coordinator:<sha7>"` to `terraform.tfvars`. The image must already be in ECR, so apply the ECR repository first (`terraform apply -target=aws_ecr_repository.app`), merge or re-run `ci` `publish` so the image is pushed, then apply the rest. See [DELIVERY](DELIVERY.md) section 3.
- **First apply order (done).** `coordinator_image` is a required Terraform variable and no image exists before the first publish. Publish the image (after the ECR repository exists) before applying the ECS service, or the task cannot start.
- **`REDIS_URL` is required.** The coordinator refuses to start without it; there is no degraded mode without the job consumer.
- **After the first apply (done).** The temporary branches that treated a missing or denied coordinator as "not provisioned" (`ci.yml` existence check, `coordinator_provisioned` in `scripts/lib/dev-common.sh`) and the image-missing skip in `deploy-dev.sh` are removed; the coordinator is deployed like the other three services.

## 9. Configuration parity (rule E1)

Source of truth for rule E1 (listed with the workflow rules in [DELIVERY](DELIVERY.md) section 9). Owner-approved specification, 2026-12-03:

All non-production environments that simulate, mock, or emulate production infrastructure must use the same applicable resource configuration as production.

This includes:

- Automated test mocks and test infrastructure
- Local development environments
- Development, staging, and other non-production environments
- Infrastructure emulators, such as ElasticMQ queues

When a production resource configuration is added, changed, or removed, the equivalent configuration must be applied to every relevant mock, emulator, and non-production resource.

For example, if a production Amazon SQS queue defines a `RedrivePolicy` with a dead-letter queue and maximum receive count, the corresponding ElasticMQ queue used locally and in tests must define the same `RedrivePolicy` behavior.

Configuration may differ only where the difference is intentional and required by the environment. Any exception must be documented in the configuration or accompanying code, including why production parity is not applicable.

### How this repository applies it

- **One definition per resource.** A production resource whose settings are emulated elsewhere keeps them in one file under `infrastructure/config/`. Terraform reads it with `jsondecode(file(...))`; emulator configuration and test helpers are derived from or checked against it.
- **Automated check.** `tests/parity/` (unit project, runs in CI) fails when an emulator or test copy drifts from the shared file.
- **Fail fast.** Where a missing setting would change behaviour silently, the application checks it at startup. The Event Processor refuses to start on a queue without a `RedrivePolicy`.
- **Exceptions** are written next to the configuration that deviates and listed below.

| Resource | Shared definition | Copies | Documented exceptions |
|---|---|---|---|
| Inbound queue and DLQ (`csms-<env>-inbound`) | `infrastructure/config/inbound-queue.json` | `environments/dev/main.tf` (Terraform), `infrastructure/local/elasticmq.conf` (local), `tests/support/sqs.ts` (tests) | Message retention: ElasticMQ 1.x ignores it; local queues live in memory only. SSE-SQS and the DLQ redrive-allow policy: not offered by ElasticMQ. Names: `csms-local-...` locally, a random name per test file. `maxReceiveCount`: a test queue may opt in to 2 instead of 5 (`createTestQueue({ maxReceiveCount: 2 })`) in tests that check where a poison message ends up (DLQ routing); each extra receive costs at least 1 s of backoff. Tests of retry behaviour (`queue-consumer.test.ts`, `async-pipeline-redrive.test.ts`) use 5. Test consumers poll for 1 s and back off 1 s instead of 20 s and 2 s to 300 s (consumer settings, not queue settings) so tests run in seconds. CI's ElasticMQ service container has no config file because GitHub starts services before checkout; tests create their queues from the shared file instead. |
| Command-work queue and DLQ (`csms-<env>-command-work`) | `infrastructure/config/command-queue.json` | `environments/dev/main.tf` (Terraform), `infrastructure/local/elasticmq.conf` (local), `tests/support/sqs.ts` (tests), `tests/parity/command-queue.test.ts` (check) | Same exceptions as the inbound queue: retention not emulated by ElasticMQ 1.x, no SSE-SQS, no DLQ redrive-allow policy, `csms-local-...` names locally, a random name per test file, a test queue may opt in to a lower `maxReceiveCount` for DLQ routing tests, and CI's ElasticMQ has no config file so tests create queues from the shared file. Retention values equal the inbound queue's. |
| Redis (`csms-<env>-redis`): gateway leases and wakeups | `infrastructure/config/redis.json` | `environments/dev/main.tf` and `modules/cache` (Terraform), `docker-compose.yml` `redis` service and the CI service container (local), `tests/support/redis.ts` (tests), `tests/parity/redis.test.ts` (check) | Eviction policy `noeviction` and the engine line are identical everywhere. Engine version: ElastiCache `7.1`, but the local image is `redis:7.0-alpine` because no `7.1` image exists. Topology: one node in `dev` and locally (no replica, no failover); production topology is to be decided and, if it differs, must be written into `redis.json`. TLS in transit and encryption at rest: on in ElastiCache, off locally (plain `redis://`, port bound to 127.0.0.1). No AUTH locally or in ElastiCache (access is limited by security group). Tests share one Redis and isolate by a random key prefix per test (`connectTestRedis()`), cleaned with SCAN and DEL, never FLUSHALL. The CI service container cannot take command arguments, so it relies on the Redis default `noeviction`, which `tests/parity/redis.test.ts` verifies with `CONFIG GET`. Host port 6380 locally (6379 may be taken by a host Redis). |
| OpenTelemetry collector (ADOT sidecar in each ECS task, ADR 0010) | `infrastructure/config/otel-collector.yaml` (receivers, processors) and `infrastructure/config/otel-collector.json` (image, port) | `docker-compose.yml` `otel-collector` service and `infrastructure/local/otel-collector.yaml` (local), `tests/parity/otel-collector.test.ts` (check). `infrastructure/config/otel-collector-aws.yaml` and the sidecar in `modules/ecs-service` (`environments/dev/main.tf` passes the shared image and both files to every service; `modules/observability` holds the alarms and dashboard that use the EMF dimension sets) | Exporters: AWS uses `awsxray` and `awsemf`, which need AWS credentials; locally the `debug` exporter prints to the container log. Receivers, processors and the pipeline shape are identical and checked. The collector is not started by `npm run db:up` and tests do not use it (tests assert spans with an in-memory tracer, `@csms/observability/testing`). Telemetry is off unless `TELEMETRY_ENABLED=true`; `scripts/local.env` turns it on. Host port 4318. The sidecar needs 128 MiB of its own, so a task that asked for 512 MiB gets 1024 MiB while telemetry is on. The sidecar is not essential and the application does not wait for it. It reaches AWS only once applied to `dev`; the first replacement of the task definitions deregisters the revisions Terraform tracked (the services run CD's revisions, ADR 0005), and the sidecar reaches running tasks at the next deploy. |

Checklist when a production resource setting is added, changed or removed:

1. Change the shared definition (or create one under `infrastructure/config/` for a newly emulated resource).
2. Apply it to every copy in the table: Terraform, local emulator configuration, test helpers.
3. Extend the parity test so the new setting is checked.
4. If a copy cannot follow, document the exception in that file and in the table above, with the reason.

## 10. Deviations

Aside, for readers who compare this document with the original environment proposal and the requirements text:

- The requirements text and glossary name `stage` and `prod`. This document follows the proposal instead: `local`, `dev` and `prod`, with no staging.
- All AWS environments sit in one account (section 3). Isolation comes from the dimensions in section 4.
- Artifact promotion by digest and the remote state backend are described as planned because neither exists yet.

## 11. Related

- [architecture](architecture.md)
- [DELIVERY](DELIVERY.md)
- [ADR 0004: single AWS account](adr/0004-single-aws-account-environments.md)
