# Testing

How tests are organised and run in this repository, and how reliability and load runs feed [RELIABILITY](RELIABILITY.md).

Status: describes the current state, verified against `package.json`, `vitest.config.ts` and `tests/` on the day this file was written. Cloud testing is planned.

Related: [DELIVERY](DELIVERY.md) (CI gates and the change workflow), [ENVIRONMENTS](ENVIRONMENTS.md) (`local`, `dev`, `prod`), [RELIABILITY](RELIABILITY.md) (scenarios and measured evidence), [architecture](architecture.md).

## Test layers

| Location | Purpose | Vitest project | Runs where | Status |
|---|---|---|---|---|
| `*.test.ts` next to source (`packages/**/src`, `apps/**/src`) | Pure logic and unit behavior, including services against in-memory repository fakes (rule P1) | `unit` | local, CI job `node` | Exists (for example `session.test.ts`, `station-service.test.ts`, `consumer.test.ts`) |
| `tests/parity` | Environment parity (rule E1): the local ElasticMQ queue and Redis container, Terraform and the test queues and Redis use the shared production definitions in `infrastructure/config/` | `unit` | local, CI | Exists |
| `tests/protocol` | OCPP 1.6 schema and contract tests (BootNotification, Heartbeat, Authorize, StartTransaction), OCPP 2.0.1 contract tests (`ocpp201-contract.test.ts`: BootNotification, Heartbeat, Authorize, TransactionEvent, StatusNotification, MeterValues) and vendored schema provenance for both versions | `unit` | local, CI | Exists |
| `tests/integration` | Gateway, Control and Event Processor with a real PostgreSQL and ElasticMQ: boot flow across two gateway replicas, connectivity, access and Authorize, StartTransaction recovery, async pipeline (duplicates, ordering, DLQ routing in `async-pipeline.test.ts`, retries with the production redrive policy in `async-pipeline-redrive.test.ts`), read API, OCPP 2.0.1 boot and authorize (`ocpp201-boot-authorize.test.ts`), TransactionEvent Started recovery (`ocpp201-transaction-started.test.ts`), the 2.0.1 async pipeline with seqNo buffering and incomplete detection (`ocpp201-async-pipeline.test.ts`), and the Phase 2 and Phase 3 acceptance tests (`phase2-acceptance.test.ts`, `phase3-acceptance.test.ts`) | `integration` | local (Compose), CI (service containers) | Exists |
| `tests/reliability` | Failure paths: commit failure, database down, control service unreachable, response loss after commit, protocol abuse, connection lifecycle and drain | `integration` | local today | Exists (1 file, `failures.test.ts`). Runs against local fakes and fault injection, not against AWS. |
| `tests/smoke` | Post-deploy smoke tests against `dev`: `phase2-dev.ts` (OCPP 1.6: Boot, Authorize, StatusNotification, StartTransaction, MeterValues, StopTransaction) and `phase3-dev.ts` (OCPP 2.0.1: Boot, Authorize, StatusNotification, TransactionEvent Started/Updated/Ended) through the public ALB; when the operator API is reachable, each checks the session | none (`npm run smoke:dev`, `npm run smoke:dev:201`) | `dev` only, by hand | Exist. Verified against a local stack; not yet run against `dev`. |
| `tests/load` | Connection and session load profiles toward the targets in [RELIABILITY](RELIABILITY.md) | none | `dev` only | Planned. The directory does not exist. |
| `tests/support` | Shared helpers: `charger.ts` (charger harness), `db.ts` (isolated database per test), `sqs.ts` (queue + DLQ per test file), `faults.ts` (fault-injecting pool and proxies), `stack.ts` | not a test project | used by the layers above | Exists |

Notes:

- `tests/reliability` runs in the `integration` project, so `npm run test:integration` includes it.
- `tests/integration` and `tests/reliability` need PostgreSQL. `tests/support/db.ts` fails with an error, and does not skip, when the database is unreachable. It reads `TEST_DATABASE_ADMIN_URL` and defaults to `postgres://csms:csms@localhost:5433/postgres`.
- Test queues are created from `infrastructure/config/inbound-queue.json` with the production redrive policy, visibility and receive wait (rule E1, [ENVIRONMENTS](ENVIRONMENTS.md) section 9). Exceptions are documented in `tests/support/sqs.ts` and `tests/support/stack.ts`.
- Speed: tests that wait for a message to be dead-lettered cost one backoff (at least 1 s) per receive. Give each such test its own queue so waits overlap, keep backoffs short in test consumers, and lower `maxReceiveCount` only for DLQ routing tests (documented exception in `tests/support/sqs.ts`). CI caches `node_modules/.vite/vitest` so Vitest starts the slowest files first.
- Redis tests use `tests/support/redis.ts` (`connectTestRedis()`): one shared Redis, a random key prefix per test, cleanup with SCAN and DEL (never FLUSHALL). It fails, and does not skip, when Redis is unreachable. It reads `TEST_REDIS_URL` and defaults to `redis://127.0.0.1:6380`. Only the live check in `tests/parity/redis.test.ts` skips, with a warning, when Redis is down.
- The async pipeline tests need ElasticMQ. `tests/support/sqs.ts` fails, and does not skip, when it is unreachable. It reads `TEST_SQS_ENDPOINT` and defaults to `http://127.0.0.1:9324`.

## Local versus cloud tests

Local tests verify application behavior. Cloud tests verify the deployed system and its AWS integrations.

| | Local | Cloud |
|---|---|---|
| Environment | `local` (see [ENVIRONMENTS](ENVIRONMENTS.md)) | `dev`, after a dev deployment |
| Infrastructure | Docker Compose PostgreSQL and ElasticMQ | Deployed ECS services, ALB, RDS and other AWS resources |
| Test kinds | Unit, protocol, integration, reliability (fault injection in-process) | Smoke, reliability and load |
| What it proves | Application logic, protocol conformance, failure handling in code | The deployed system is reachable and wired correctly (networking, IAM, secrets, load balancer, database) and holds up under load |
| Status | Exists | Smoke test exists and is run by hand (`npm run smoke:dev`). No deploy-time smoke job, no cloud reliability or load suites (see [DELIVERY](DELIVERY.md)). |

Rules for cloud tests:

- Cloud tests run against `dev` only.
- Cloud tests never target `prod` without explicit approval.
- Load tests on `dev` share the single AWS account with `prod`, so they can use quota that `prod` needs (see [ENVIRONMENTS](ENVIRONMENTS.md)).
- Run cloud smoke tests only after a successful dev deployment.

**Assumption:** the cloud smoke, reliability and load suites will be placed under `tests/` (`tests/reliability`, `tests/load`) and selected by an environment variable or separate script. No such mechanism exists yet.

## Commands

Scripts from the root `package.json`:

| Command | What it does |
|---|---|
| `npm run db:up` | Starts the Compose `postgres` and `elasticmq` services and waits until they are healthy |
| `npm run db:down` | Stops the Compose stack |
| `npm test` | `vitest run`: all projects (`unit` and `integration`). Needs PostgreSQL and ElasticMQ. |
| `npm run test:unit` | `vitest run --project unit`: source tests and `tests/protocol`. No database needed. |
| `npm run test:integration` | `vitest run --project integration`: `tests/integration` and `tests/reliability`. Needs PostgreSQL and ElasticMQ. |
| `npm run typecheck` | `tsc -b` plus `tsc -p tests/tsconfig.json` |
| `npm run lint` | `eslint .` |

Local run:

```sh
npm run db:up
npm test
npm run db:down
```

CI runs `typecheck`, `lint`, `test:unit` and `test:integration` in job `node`. The gates and merge rules are in [DELIVERY](DELIVERY.md) and are not repeated here.

`npm run smoke:dev` runs `tests/smoke/phase2-dev.ts` (OCPP 1.6, station `DEMO-001`) and `npm run smoke:dev:201` runs `tests/smoke/phase3-dev.ts` (OCPP 2.0.1, station `DEMO-002`). Both need `SMOKE_WS_URL` and Node with `--experimental-strip-types`. There are no scripts for load tests yet.

## Property-based testing

Use property-based tests for pure logic where a rule holds for many inputs:

- OCPP frame and message adapters (parse then serialize round trips, rejection of malformed input).
- Idempotency keys and retry decisions.
- Sequence ordering and duplicate handling.
- Validation functions with defined input ranges.

Do not use them for Terraform, service wiring, HTTP routes with a fixed contract, or tests that need a database and take long per run. Use example-based tests there.

Guidelines:

- State the property in one sentence in the test name or a comment, and name the requirement or rule it supports.
- Write generators that produce valid inputs for the domain, not arbitrary strings.
- Keep a failing counterexample as a fixed example test.

`fast-check` is a root devDependency, approved in [ADR 0007](adr/0007-phase-3-ocpp-201.md) (R7). The first property test is the TransactionEvent ordering property in `packages/domain/sessions/src/transaction-events.test.ts`: every delivery order of a complete event set, with duplicates, reaches the same projection as in-order delivery.

## Linking tests to RELIABILITY.md

[RELIABILITY](RELIABILITY.md) holds evidence. This file holds how the evidence is produced. The two files link both ways:

1. **Test to scenario.** Each reliability or load test names the RELIABILITY.md scenario row it supports, in the `describe` or `it` title or a comment directly above it. Example: `// RELIABILITY: Concurrent boots for one station`.
2. **Scenario to test.** Each scenario row and each measured result row in [RELIABILITY](RELIABILITY.md) links to the test file that produced it under `tests/reliability` or `tests/load`, and to the location of the run output.
3. **Measured values.** A figure goes into RELIABILITY.md only with value, date, environment, method and a link to the test. Local runs are recorded as `local` and are not presented as cloud results.
4. **Same PR.** A change to retry, idempotency, locking, timeout or capacity behavior updates the test and RELIABILITY.md in the same pull request (rule R1 in [DELIVERY](DELIVERY.md)).

Today `tests/reliability/failures.test.ts` covers failure paths but its tests do not yet carry scenario references. Adding them belongs with the creation of RELIABILITY.md.

## Why this file exists

This file separates how tests are built and run (directories, harness, local versus cloud, evidence handling) from the delivery pipeline described in [DELIVERY](DELIVERY.md). DELIVERY.md keeps one paragraph and a link to this file.
