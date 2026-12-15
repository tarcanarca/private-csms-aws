# Testing

How tests are organised and run in this repository, and how reliability and load runs feed [RELIABILITY](RELIABILITY.md).

Status: describes the current state, verified against `package.json`, `vitest.config.ts` and `tests/` on the day this file was written. Cloud testing is planned.

Related: [DELIVERY](DELIVERY.md) (CI gates and the change workflow), [ENVIRONMENTS](ENVIRONMENTS.md) (`local`, `dev`, `prod`), [RELIABILITY](RELIABILITY.md) (scenarios and measured evidence), [architecture](architecture.md).

## Test layers

| Location | Purpose | Vitest project | Runs where | Status |
|---|---|---|---|---|
| `*.test.ts` next to source (`packages/**/src`, `apps/**/src`) | Pure logic and unit behavior, including services against in-memory repository fakes (rule P1) | `unit` | local, CI job `node` | Exists (for example `session.test.ts`, `station-service.test.ts`, `consumer.test.ts`) |
| `tests/parity` | Environment parity (rule E1): the local ElasticMQ queues (inbound and command-work), Redis container and OpenTelemetry collector (image, shared receivers and processors, the AWS exporters, the Terraform wiring, and that every alarm and widget on a service metric uses a dimension set the collector creates), Terraform and the test queues and Redis use the shared production definitions in `infrastructure/config/` | `unit` | local, CI | Exists |
| `tests/protocol` | OCPP 1.6 schema and contract tests (BootNotification, Heartbeat, Authorize, StartTransaction), OCPP 2.0.1 contract tests (`ocpp201-contract.test.ts`: BootNotification, Heartbeat, Authorize, TransactionEvent, StatusNotification, MeterValues) and vendored schema provenance for both versions | `unit` | local, CI | Exists |
| `tests/integration` | Gateway, Control and Event Processor with a real PostgreSQL and ElasticMQ: boot flow across two gateway replicas, connectivity, access and Authorize, StartTransaction recovery, async pipeline (duplicates, ordering, DLQ routing in `async-pipeline.test.ts`, retries with the production redrive policy in `async-pipeline-redrive.test.ts`), read API, OCPP 2.0.1 boot and authorize (`ocpp201-boot-authorize.test.ts`), TransactionEvent Started recovery (`ocpp201-transaction-started.test.ts`), the 2.0.1 async pipeline with seqNo buffering and incomplete detection (`ocpp201-async-pipeline.test.ts`), the Phase 2 and Phase 3 acceptance tests (`phase2-acceptance.test.ts`, `phase3-acceptance.test.ts`), the Phase 5 driver group token and authorization evidence tests (`driver-group-token-evidence.test.ts`), the Phase 5 reservation operation tests (`reservation-operations.test.ts`: migration `0012`, the reservation repository, the fenced claim and the outcomes; `phase5-reservation-delivery.test.ts`: a `ReserveNow` and a `CancelReservation` through the real Coordinator, Redis, gateway and Event Processor on both protocols; since task 5 the charger answers the capability probe first, because a `ReserveNow` is only claimable after one; `reservation-operations.test.ts` also holds the capability gate on the claim), the Phase 5 operator API tests (`reservation-api.test.ts`: create, idempotency, every admission refusal, capacity and the per-driver limit under concurrency, reading, and the group token in `Authorize` and `StartTransaction` answers; `phase5-reservation-16.test.ts` and `phase5-reservation-201.test.ts`: the whole story with a simulated charger on OCPP 1.6J and 2.0.1, offline creation, probe on reconnect, one `ReserveNow`, confirmation, `parentIdTag` or `groupIdToken`, and the unsupported, disabled, unanswered-variable and silent-probe branches; `reservation-consumption.test.ts`: a started session consumes the reservation on both protocols, by wire id, by inference and by earlier authorization evidence, and the concurrency cases; `reservation-lifecycle.test.ts`: cancellation and expiry through the real claim and outcome endpoints, with deterministic lock tests that hold the station row on a connection of their own; `phase5-acceptance.test.ts`: the Phase 5 gate as one story per protocol through Control, the Coordinator, Redis, the gateway, the Event Processor and a simulated charger; `tests/support/reservations.ts` holds the shared setup; these start Control with `startControl(pool, { reservations: { enabled: true } })`, because creating is off by default, a parity exception for rule E1), the Phase 5 reservation capability and capacity tests (`reservation-capability.test.ts`: repository rules, capacity facts, and probe end to end through the gateway; `startGateway` runs the probe only with `probe: true` because it sends the station a CALL and many tests count or await the server's CALLs, a parity exception for rule E1), the Phase 6 acceptance story (`phase6-acceptance.test.ts`: the gate of architecture section 12 in five steps with the Coordinator's reconcile loop, a second Control instance, an in-memory tracer and meter provider, and a poison message in the DLQ), the Phase 6 incident tests (`phase6-incidents.test.ts`: migration `0016` constraints, each detector on real data with the evidence moved into the past, the Coordinator loop, reconciliation changing no session, command, reservation or station row, and the operator API), the Phase 6 metrics tests (`phase6-metrics.test.ts`: call results, processor outcomes, connection counts, route-templated HTTP duration, the operational summary against seeded data, and the outbox gauges while nobody publishes), the Phase 6 trace propagation tests (`phase6-tracing.test.ts`: the StopTransaction and RemoteStart flows are one trace with the expected parents through the gateway, SQS, the outbox, the Coordinator, Redis wakeups and Control, using an in-memory tracer from `@csms/observability/testing`), and the Phase 4 delivery tests (`phase4-delivery.test.ts`, see below) | `integration` | local (Compose), CI (service containers) | Exists |
| `tests/reliability` | Failure paths: commit failure, database down, control service unreachable, response loss after commit, protocol abuse, connection lifecycle and drain, Coordinator killed mid-publish, Redis or Control unreachable for the Coordinator | `integration` | local today | Exists (`failures.test.ts`, `phase4-coordinator-faults.test.ts`). Runs against local fakes and fault injection, not against AWS. |
| `tests/smoke` | Post-deploy smoke tests against `dev`: `phase2-dev.ts` (OCPP 1.6: Boot, Authorize, StatusNotification, StartTransaction, MeterValues, StopTransaction) and `phase3-dev.ts` (OCPP 2.0.1: Boot, Authorize, StatusNotification, TransactionEvent Started/Updated/Ended) through the public ALB; when the operator API is reachable, each checks the session | none (`npm run smoke:dev`, `npm run smoke:dev:201`) | `dev` only, by hand | Exist. Verified against a local stack; not yet run against `dev`. |
| `tests/load` | Connection and session load profiles toward the targets in [RELIABILITY](RELIABILITY.md) | none | `dev` only | Planned. The directory does not exist. |
| `tests/support` | Shared helpers: `charger.ts` (charger harness), `db.ts` (isolated database per test), `sqs.ts` (queue + DLQ per test file; `createTestQueue({ config: 'command' })` for the command-work queue), `faults.ts` (fault-injecting pool, HTTP proxies and `tcpProxy` for Redis), `stack.ts` | not a test project | used by the layers above | Exists |

Notes:

- `tests/reliability` runs in the `integration` project, so `npm run test:integration` includes it.
- `tests/integration` and `tests/reliability` need PostgreSQL. `tests/support/db.ts` fails with an error, and does not skip, when the database is unreachable. It reads `TEST_DATABASE_ADMIN_URL` and defaults to `postgres://csms:csms@localhost:5433/postgres`.
- Test queues are created from `infrastructure/config/inbound-queue.json` (or `command-queue.json` for the command-work queue) with the production redrive policy, visibility and receive wait (rule E1, [ENVIRONMENTS](ENVIRONMENTS.md) section 9). Exceptions are documented in `tests/support/sqs.ts` and `tests/support/stack.ts`.
- Speed: tests that wait for a message to be dead-lettered cost one backoff (at least 1 s) per receive. Give each such test its own queue so waits overlap, keep backoffs short in test consumers, and lower `maxReceiveCount` only for DLQ routing tests (documented exception in `tests/support/sqs.ts`). CI caches `node_modules/.vite/vitest` so Vitest starts the slowest files first.
- Redis tests use `tests/support/redis.ts` (`connectTestRedis()`): one shared Redis, a random key prefix per test, cleanup with SCAN and DEL (never FLUSHALL). It fails, and does not skip, when Redis is unreachable. It reads `TEST_REDIS_URL` and defaults to `redis://127.0.0.1:6380`. Only the live check in `tests/parity/redis.test.ts` skips, with a warning, when Redis is down.
- The async pipeline tests need ElasticMQ. `tests/support/sqs.ts` fails, and does not skip, when it is unreachable. It reads `TEST_SQS_ENDPOINT` and defaults to `http://127.0.0.1:9324`.

### Phase 4 delivery (`tests/integration/phase4-delivery.test.ts`)

Proves the Phase 4 gate of ADR 0008 ("the correct owner receives the job, a stale owner is fenced, ambiguous outcomes are tracked safely") on OCPP 1.6 and 2.0.1. It runs the whole chain: operator HTTP API, Control, PostgreSQL, Redis (port 6380, per-test key prefix), four gateway instances, simulated chargers, ElasticMQ and the real Event Processor. The wakeup publisher stands in for the Coordinator of PR 3; the reconnect re-query is exercised without any wakeup.

| Section | What it proves |
|---|---|
| Correct owner receives the job | After a station moves from gateway A to B, a wakeup to B sends exactly one CALL; `Accepted` makes the command `Acknowledged` through SQS and the Processor; the charger's session (StartTransaction or TransactionEvent Started) completes it with the matched session; a remote stop completes on StopTransaction or Ended |
| Stale owner is fenced | A wakeup to the superseded gateway sends nothing (no connection, or Control rejects the claim because the gateway still holds the old socket and epoch); a direct claim with the old connection id or epoch gets 409 `fenced` and leaves no attempt row; if the claim succeeded just before the reconnect, the old owner's outcome is `ConnectionLost`, the command is `Indeterminate`, and the new owner is never sent the CALL |
| Ambiguous outcomes | No reply (`Timeout`), dropped socket (`ConnectionLost`) and an invalid response all give `Indeterminate`; a matching session then completes the command, an unrelated one does not; `CALLERROR` gives `Failed`, `Rejected` gives `Rejected`. In every case the charger received exactly one CALL |
| Offline then reconnect | A command created while the station is offline stays `Queued` and is sent once on reconnect, not again on the next one; a command past its TTL is refused by the claim, becomes `Expired` through the sweep, and is never sent |
| Redis down | A gateway with an unreachable Redis still sets the epoch from Control and delivers the queued command; the outcome completes through SQS |
| Redaction | No inbound-queue envelope published by any gateway and no `outbox_event` payload contains the raw idTag; terminal commands have the tag scrubbed; the dead-letter queue is empty |

Parity exceptions (rule E1): gateway CALL response timeout 500 ms on the "short" gateway and lease renew 100 ms (production 30 s each); the Processor long-polls for 1 s (see `startProcessor`). Negative assertions ("nothing was sent") listen for 300 ms. One case is marked `it.fails` (2.0.1: an unrelated `remoteStartId` must not complete a command) because the 2.0.1 adapter drops `transactionInfo.remoteStartId`; change it to `it` when that is fixed.

### Phase 4 Coordinator (`tests/integration/phase4-coordinator.test.ts`)
Proves the Command Reconciliation Coordinator (ADR 0008) on OCPP 1.6 and 2.0.1 with the real classes. `startCoordinator()` in `tests/support/stack.ts` wires `OutboxPublisher`, the job consumer with `createJobHandler`, and `SweepRunner` in-process like the app's `main.ts`: its own pool that logs in as `csms_coordinator` (`coordinatorLoginUrl()` in `tests/support/db.ts` runs `ALTER ROLE ... LOGIN PASSWORD` as the admin user under an advisory lock, because the role is cluster-wide and test files run in parallel), Control over HTTP, the command-work test queue, and Redis with the per-test key prefix (the gateway under test uses the same prefix). It records every received job in `jobs`. `startControl()` takes `commandTimings` to shorten the stale-dispatch threshold.
| Test | What it proves |
|---|---|
| Role isolation | The pool is `csms_coordinator`: it reads the outbox and is denied other tables and DELETE. The other tests prove the publisher works with that role |
| Happy path | The outbox row is published (`published_at` set, payload without the idTag); one SQS message with `commandId`, `stationId`, `commandType`, `createdAt`; the job wakes the lease owner; one CALL; `Acknowledged`; the job is retried until the command left `Queued`, then deleted, and no further receive happens |
| Duplicate publication | Two extra copies of the job plus a republished outbox row (`published_at` reset to NULL, the crash window) give one `command_attempt` and one CALL |
| Offline then reconnect | No lease: the job is acked and deleted, the command stays `Queued`; the reconnect re-query delivers it once without a wakeup |
| Past TTL | After `expires_at` moves to the past, the sweep loop makes it `Expired`; a later reconnect receives no CALL |
| Stale dispatch | A `Dispatched` command whose charger never answers becomes `Indeterminate` through the sweep loop (Control stale threshold 2 s; the gateway response timeout is 30 s, so the sweep, not the gateway, does it) |
Parity exceptions (rule E1), documented on `startCoordinator`: outbox poll 100 ms and sweep 200 ms (production 1 s and 15 s); the job consumer long-polls for 1 s and retries after 1 s; leases are read through a key prefix (the app uses none); the role has a test password. The command-work queue itself uses `command-queue.json`. Negative assertions listen for 300 ms; the "retry stopped" check waits 1.5 s, longer than one retry backoff.
### Phase 4 acceptance (`tests/integration/phase4-acceptance.test.ts`)
The Phase 4 gate as one story per protocol version (OCPP 1.6 and 2.0.1), everything real in-process: Control and PostgreSQL, gateways A and B with Redis leases, the Coordinator (`startCoordinator()`, login role `csms_coordinator`), the command-work queue, the inbound queue with the Event Processor, and a simulated charger. It complements `phase4-delivery` (wakeups injected by hand) and `phase4-coordinator` (one gateway) and does not repeat their case lists. The steps run in order inside one `describe` per protocol:
| Step | What it proves |
|---|---|
| 1. Supersede | The station connects to A, then to B; A's socket closes with 4000, the epoch is bumped, the lease names B |
| 2. Stale owner fenced | With a `Queued` command and the Coordinator not yet running: a forced wakeup to A sends nothing; a direct claim with the old connection id and epoch gets 409 `fenced`; no attempt row, no CALL on either socket |
| 3. Correct owner | The Coordinator starts and publishes; wakeups reach B (a Redis probe listens on both channels), A sees only the forced one; one CALL; `Accepted` gives `Acknowledged`; the charger's session gives `Completed` with the matched session |
| 4. Remote stop | The CALL names the transaction of step 3, and the session ending gives `Completed` |
| 5. Ambiguous | A charger that never replies gives `Timeout` and `Indeterminate`; the Coordinator does not resend (one CALL, one attempt); a matching session then completes it |
| 6. Redaction | No raw idTag in the outbox, the job bodies, the inbound envelopes or the logs of Control, the gateways and the Coordinator (debug level, captured); both dead-letter queues are empty |
Deviation from the gate's wording, on purpose: the stale-owner step runs before the Coordinator starts, because a running Coordinator wakes the owner within the outbox poll interval and a command cannot be held `Queued` for the fencing checks. Parity exceptions (rule E1): gateway CALL response timeout 500 ms and lease renew 100 ms (production 30 s each); see `startCoordinator` and `startProcessor` for the rest.
### Phase 4 Coordinator failure paths (`tests/reliability/phase4-coordinator-faults.test.ts`)
OCPP 1.6 only, because the faults sit below the protocol. Each test starts its own Coordinator and command-work queue and stops it afterwards (a Coordinator reads the whole outbox, so a leftover one would publish the next test's commands). The faults affect the Coordinator only; the gateway reaches Redis and Control directly.
| Test | Scenario row in [RELIABILITY](RELIABILITY.md) | What it proves |
|---|---|---|
| Coordinator killed after `SendMessageBatch` and before COMMIT | Coordinator crashes between `SendMessageBatch` and the `published_at` commit | `faultyPool` makes COMMIT fail after the send (outbox loop only), so the row stays unpublished and the queue holds duplicate jobs; after that process stops, a fresh Coordinator publishes again and works through every duplicate: one `command_attempt`, one CALL, no job lost, dead-letter queue empty |
| Redis unreachable for the Coordinator | Redis down at the Coordinator | With `tcpProxy` down: the job's receive count rises and no CALL is sent, while the outbox still publishes a command created meanwhile and the sweep still expires an aged one; after `tcpProxy` is back the CALL arrives without operator action |
| Gateway never received the wakeup | Gateway wakeup is a hint (no row yet; the behaviour is in ADR 0008) | No Coordinator runs, the station is online with a lease, the command stays `Queued`; a reconnect delivers it once and a further reconnect does not repeat it |
| Control unreachable for the Coordinator | none yet | With `switchableProxy` answering 503: the job is retried, the outbox still publishes, the sweep is retried (the aged command stays `Queued`); after recovery the CALL arrives and the aged command expires |
Fault helpers in `tests/support/faults.ts`: `faultyPool` (connect or COMMIT fails), `delayingProxy` and `switchableProxy` (Control slow or 503), `tcpProxy(host, port)` (`setDown(true)` destroys open connections and closes new ones at once, like an unreachable host; the shared Redis container is never stopped). `startCoordinator` takes `loops` (which loops run), `wrapPool` (fault injection on the Coordinator's pool) and `logger`. Outages last about two job retries because the production redrive policy dead-letters a job on its fifth receive.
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
