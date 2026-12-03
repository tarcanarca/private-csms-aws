# Reliability

Failure scenarios, retry and idempotency behaviour, and measured results for the private AWS CSMS.

**This file holds evidence, not targets.** A figure appears in the measured-results table only when it comes from an executed test or an observed run, with its date, environment and method. Where no such result exists, the topic reads "not yet measured".

**Status:** Describes current state. No latency, throughput, recovery-time or capacity measurement has been recorded yet.

**Related:** [architecture](architecture.md) · [ADR 0001](adr/0001-phase-0-1-decisions.md) · [ADR 0002 locking](adr/0002-locking-strategy.md) · [ADR 0003 repository port](adr/0003-repository-port.md) · [ADR 0004 single AWS account](adr/0004-single-aws-account-environments.md) · [ADR 0005 CD owns the running image](adr/0005-cd-owns-running-image.md) · [ADR 0006 Phase 2](adr/0006-phase-2-authorized-session.md)

## 1. Targets (not results)

These targets come from [architecture section 1](architecture.md#1-goals-and-scope). They are goals that require load testing. Nothing in this file claims they are met.

| Target | Value | Status |
|---|---|---|
| Concurrently connected stations | 10,000 | target, not yet measured |
| Concurrent charging sessions | 5,000 | target, not yet measured |
| Availability objective | 99.9% | target, not yet measured |

## 2. Failure scenarios

"Evidence" links to an automated test that checks the behaviour (pass/fail). Such a test shows the behaviour exists. It is not a measurement and does not appear in the measured-results table. "none yet" means no ADR records the scenario, and "not yet exercised" means no test covers it.

| Scenario | Expected behaviour | ADR | Architecture section | Evidence |
|---|---|---|---|---|
| Concurrent boots for one station from two gateway replicas | Boots for the same station are serialized by a row lock (`SELECT ... FOR UPDATE`). The second boot waits, then sees the first boot's committed state. Boots for different stations do not block each other. | [ADR 0002](adr/0002-locking-strategy.md), [ADR 0001](adr/0001-phase-0-1-decisions.md) (D6) | [3.1](architecture.md#31-ocpp-gateway--ecs-fargate), [7](architecture.md#7-reliable-processing-patterns) | [boot-flow.test.ts](../tests/integration/boot-flow.test.ts) ("serializes concurrent boots"). Behaviour test only. Lock wait beyond `statement_timeout` is not tested (see ADR 0002 assumption). |
| Duplicate or reordered SQS delivery (OCPP 1.6) | Inbox primary key on the idempotency key: a duplicate delivery returns `duplicate` with no effect. A station resend with a new message id is absorbed by domain rules: StatusNotification applies only if newer, meter samples dedup on fingerprint, a repeated Stop with the same values is a duplicate. Reordered StatusNotification is `stale`. OCPP 2.0.1 `seqNo` ordering is not built. | [ADR 0006](adr/0006-phase-2-authorized-session.md) (Q5 to Q8) | [5](architecture.md#5-processing-contracts-ocpp-calls), [7](architecture.md#7-reliable-processing-patterns) | [async-pipeline.test.ts](../tests/integration/async-pipeline.test.ts), [phase2-acceptance.test.ts](../tests/integration/phase2-acceptance.test.ts). Behaviour tests only. |
| Conflicting async input | Same idempotency key with a different payload, or a Stop that contradicts a completed session: 422, nothing changes, the message is backed off like a retry and reaches the DLQ after `maxReceiveCount` receives (about 62 s). No DLQ alarm exists yet (ADR 0006 F2). | [ADR 0006](adr/0006-phase-2-authorized-session.md) (Q4, Q5, Q8, F2) | [7](architecture.md#7-reliable-processing-patterns) | [async-pipeline.test.ts](../tests/integration/async-pipeline.test.ts) ("conflicting payload", "conflicting StopTransaction"). Behaviour tests only. |
| Async event for an unknown transaction | 409, nothing stored, retried with backoff, then dead-lettered. A redrive after the start is known applies it. | [ADR 0006](adr/0006-phase-2-authorized-session.md) (Q9, F2) | [7](architecture.md#7-reliable-processing-patterns) | [async-pipeline.test.ts](../tests/integration/async-pipeline.test.ts) ("unknown transaction"). Behaviour test only. |
| Control unavailable while events are queued | The processor keeps messages and retries with visibility backoff; they are processed once Control is back, unless `maxReceiveCount` is exhausted first. | [ADR 0006](adr/0006-phase-2-authorized-session.md) (Q4) | [7](architecture.md#7-reliable-processing-patterns) | [async-pipeline.test.ts](../tests/integration/async-pipeline.test.ts) ("Control down, then up"). Behaviour test only. With `maxReceiveCount` 5 and visibility 2, 4, 8, 16, 32 s after the failed receives, a message is dead-lettered about 62 s after its first failed attempt, so a Control outage longer than about a minute dead-letters events that arrived at its start (redrive needed, ADR 0006 F2). Computed from the configuration, not measured. |
| Inbound queue unavailable at the gateway | The gateway does not acknowledge: CALLERROR `InternalError`; the station retries. | [ADR 0006](adr/0006-phase-2-authorized-session.md) (Q2) | [5](architecture.md#5-processing-contracts-ocpp-calls) | [async-pipeline.test.ts](../tests/integration/async-pipeline.test.ts), [session.test.ts](../apps/ocpp-gateway/src/session.test.ts). Behaviour tests only. |
| Lost HTTP response after commit (synchronous call) | The domain state is committed. The station's retry with the same message id returns the stored decision. A new message id is a new boot. A late Control reply times out at the station. | [ADR 0001](adr/0001-phase-0-1-decisions.md) (D4, D5) | [5](architecture.md#5-processing-contracts-ocpp-calls) | [failures.test.ts](../tests/reliability/failures.test.ts) ("commit-then-response-loss"), [boot-flow.test.ts](../tests/integration/boot-flow.test.ts) ("returns the stored decision for a retried boot request"). Behaviour tests only. |
| Lost StartTransaction reply after commit | The session is committed. The station's resend (any message id, connection or replica) matches the natural key and returns the stored `transactionId` and status; no second session or outbox row is written. | [ADR 0006](adr/0006-phase-2-authorized-session.md) (S3) | [5](architecture.md#5-processing-contracts-ocpp-calls), [7](architecture.md#7-reliable-processing-patterns) | [start-transaction.test.ts](../tests/integration/start-transaction.test.ts) ("commit-then-response-loss", "resend through the other replica"). Behaviour tests only. |
| Concurrent identical StartTransaction through two replicas | Both inserts race on the natural-key unique index; one inserts, the other waits for its commit, conflicts, and reads the committed row. Both replies carry the same `transactionId`. | [ADR 0006](adr/0006-phase-2-authorized-session.md) (S3) | [7](architecture.md#7-reliable-processing-patterns) | [start-transaction.test.ts](../tests/integration/start-transaction.test.ts) ("concurrent identical starts"). Behaviour test only. |
| Control service unavailable at handshake or boot | Handshake fails closed with HTTP 503. Boot returns CALLERROR `InternalError` without fabricating a decision. Heartbeat is answered locally and is unaffected. | [ADR 0001](adr/0001-phase-0-1-decisions.md) (D1, D3, A5) | [5](architecture.md#5-processing-contracts-ocpp-calls) | [failures.test.ts](../tests/reliability/failures.test.ts) ("Control unreachable", "database down"). Behaviour tests only. |
| Redis outage with commands pending | Architecture direction: pause new cross-instance command dispatch instead of relying on stale ownership. **Assumption:** not implemented. ADR 0001 A1 states that Phase 1 has no Redis and D9 defers cross-instance fencing to Phase 4. | none yet | [7](architecture.md#7-reliable-processing-patterns) (Distributed WebSocket ownership) | not yet exercised |
| Gateway connectivity reports lost, reordered or late | Reports are best-effort and never affect an OCPP reply. `last_seen_at` only moves forward (`GREATEST`). A disconnect clears the connection only when its id matches, so a stale disconnect after a reconnect via another replica is ignored. A gateway that dies without reporting leaves the connection id set; `online` turns false after 2 × the heartbeat interval. | [ADR 0006](adr/0006-phase-2-authorized-session.md) (C) | [5](architecture.md#5-processing-contracts-ocpp-calls) | [connectivity.test.ts](../tests/integration/connectivity.test.ts), [connectivity-reporter.test.ts](../apps/ocpp-gateway/src/connectivity-reporter.test.ts). Behaviour tests only. |
| Database failover during a request | Architecture direction: RDS Multi-AZ. The in-flight request fails, and the station retries. **Assumption:** the exact client-visible behaviour is unknown. ADR 0001 D11 sets Multi-AZ to false in dev, so a real failover cannot be exercised there today. The "database down" test only simulates an unreachable database. | none yet | [9](architecture.md#9-aws-infrastructure) | not yet exercised (see the "database down" test above for the unreachable-database case) |

A scenario without an ADR is a signal to write one, or to record why none applies.

## 3. Retries and idempotency

| Path | Mechanism | Source | Evidence |
|---|---|---|---|
| Boot (gateway to Control) | No gateway retry. The station's own retry is the retry. Timeouts: handshake auth 3 s, Boot 5 s. | [ADR 0001](adr/0001-phase-0-1-decisions.md) D3, D10 | [failures.test.ts](../tests/reliability/failures.test.ts) (behaviour only; the timeout values are not measured here) |
| Boot replay | Unique key `(station_id, connection_id, ocpp_message_id)` on `station.boot_event` stores the full decision. A replay under the row lock returns the stored decision. | [ADR 0001](adr/0001-phase-0-1-decisions.md) D5 | [boot-flow.test.ts](../tests/integration/boot-flow.test.ts) (behaviour only) |
| Authorize (gateway to Control) | No gateway retry; the station's own retry is the retry. Timeout 5 s (`AUTHORIZE_TIMEOUT_MS`). Timeout or any non-2xx becomes CALLERROR `InternalError`; a decision is never fabricated. Read-only, so a retried request needs no idempotency record. A connection whose Boot was `Rejected` gets `SecurityError` without a Control call. | [ADR 0006](adr/0006-phase-2-authorized-session.md) | [access-authorize.test.ts](../tests/integration/access-authorize.test.ts), [session.test.ts](../apps/ocpp-gateway/src/session.test.ts) (behaviour only) |
| StartTransaction (gateway to Control) | No gateway retry; the station's resend is the retry. Timeout 5 s (`START_TRANSACTION_TIMEOUT_MS`). Timeout or non-2xx becomes CALLERROR `InternalError`. Idempotent on the natural key; the session and its `SessionStarted` outbox row commit in one transaction, or neither does. | [ADR 0006](adr/0006-phase-2-authorized-session.md) (S) | [start-transaction.test.ts](../tests/integration/start-transaction.test.ts), [session-service.test.ts](../apps/charging-control/src/session-service.test.ts) (behaviour only) |
| Async publish (gateway to SQS) | Enqueue-before-ack. Timeout 3 s (`PUBLISH_TIMEOUT_MS`); the SDK makes at most 2 attempts within it. Failure becomes CALLERROR `InternalError`. | [ADR 0006](adr/0006-phase-2-authorized-session.md) (Q2) | [async-pipeline.test.ts](../tests/integration/async-pipeline.test.ts) (behaviour only) |
| Event processing (processor to Control) | Delete only after 2xx. Retry 409, 5xx, other 4xx, network errors and the 10 s timeout (`CONTROL_TIMEOUT_MS`) with visibility `min(2 s × 2^(receives-1), 300 s)`. 400/422 and invalid envelopes are rejected with the same backoff and reach the DLQ after `maxReceiveCount` receives (about 62 s). Startup fails on a queue without a `RedrivePolicy`. Long poll 20 s, batch 10, concurrency 10 per task. Graceful stop lets the last poll finish (up to 20 s), releases what it returned and waits for messages in flight. | [ADR 0006](adr/0006-phase-2-authorized-session.md) (Q4) | [queue-consumer.test.ts](../tests/integration/queue-consumer.test.ts) (reject and retry back off, then DLQ; missing DLQ refused), [consumer.test.ts](../packages/messaging/src/consumer.test.ts), [handler.test.ts](../apps/charging-event-processor/src/handler.test.ts), [async-pipeline.test.ts](../tests/integration/async-pipeline.test.ts) (behaviour only) |
| Inbound queue (`csms-dev-inbound`) | SQS Standard, at-least-once, may reorder. Visibility 60 s (above the 10 s Control timeout), `maxReceiveCount` 5, retention 4 days, DLQ retention 14 days, SSE-SQS. The processor overrides visibility per message for backoff. | [ADR 0006](adr/0006-phase-2-authorized-session.md) (I1) | not yet exercised against real SQS (ElasticMQ in tests) |
| Inbound event idempotency | Inbox row + domain effect + outbox in one transaction; key = version, station, connection, message id, event type; payload hash detects conflicts. | [ADR 0006](adr/0006-phase-2-authorized-session.md) (Q3, Q5) | [async-pipeline.test.ts](../tests/integration/async-pipeline.test.ts) (behaviour only) |
| StopTransaction completion | Optimistic update guarded by `state = 'Active'` and `row_version` (L2); a lost race re-reads once and judges the stop as duplicate or conflict. | [ADR 0006](adr/0006-phase-2-authorized-session.md) (Q8) | [async-pipeline.test.ts](../tests/integration/async-pipeline.test.ts) (behaviour only; the concurrent race itself is not forced in a test) |
| Driver and tag state changes (operator API) | Optimistic row version (rule L2). A stale `rowVersion` returns 409 `version_conflict`; the caller re-reads and retries. | [ADR 0002](adr/0002-locking-strategy.md), [ADR 0006](adr/0006-phase-2-authorized-session.md) | [access-authorize.test.ts](../tests/integration/access-authorize.test.ts) (behaviour only) |
| Connectivity report (gateway to Control) | No retry; a failed report is dropped and superseded by the next. Timeout 2 s (`CONNECTIVITY_TIMEOUT_MS`). `heartbeat` reports throttled to one per 60 s per connection (`CONNECTIVITY_THROTTLE_MS`); the throttle advances even on failure so a down Control is not hit on every frame. Drain waits for reports already started. Applied with one atomic `UPDATE`, no row lock. | [ADR 0006](adr/0006-phase-2-authorized-session.md) (C) | [connectivity-reporter.test.ts](../apps/ocpp-gateway/src/connectivity-reporter.test.ts), [connectivity.test.ts](../tests/integration/connectivity.test.ts) (behaviour only) |
| Boot ordering | `last_boot_at` uses `GREATEST`, so a late-applied older boot cannot move it backwards. | [ADR 0001](adr/0001-phase-0-1-decisions.md) D6 | not yet exercised |
| Per-station serialization | Pessimistic row lock (rule L1). Optimistic row version (rule L2) is used for driver and tag updates. | [ADR 0002](adr/0002-locking-strategy.md) | see the first scenario row |
| Database timeouts | The pool sets `statement_timeout` to 5 s and `idle_in_transaction_session_timeout` to 10 s. No `lock_timeout` is set. | [ADR 0002](adr/0002-locking-strategy.md) | not yet exercised |
| Deploy to `dev` (`cd` workflow, `scripts/deploy-dev.sh`) | One deploy at a time (`concurrency: cd-dev`, queued runs wait). Order: new task definition revisions, then migrations as a one-off task (timeout 600 s, must exit 0), then service updates. A failed or timed-out migration stops the deploy before any service changes. The rollout wait times out after 1200 s. The ECS deployment circuit breaker rolls back a failing rollout and the run fails. Migrations must work with the previous and the next application version (expand, then contract), because old tasks run during the rollout. | [ADR 0005](adr/0005-cd-owns-running-image.md), [DELIVERY](DELIVERY.md) section 5 | not yet exercised (needs the one-time setup in DELIVERY section 3) |
| Outbox, command retries | Outbox rows are written in the domain transaction (ADR 0006 S6, S7); no publisher yet (Phase 4). Command retries: **Assumption:** not implemented yet. | none yet | not yet exercised |

## 4. Measured results

Only rows with all seven cells filled are allowed. Environment is one of `local`, `dev` or `prod`. Date is ISO 8601.

| Topic | Metric | Value | Date | Environment | Method | Evidence link |
|---|---|---|---|---|---|---|
| _no measured results yet_ | | | | | | |

Topics without a measured result:

| Topic | Status |
|---|---|
| Latency (for example OCPP response time, p50/p95/p99) | not yet measured |
| Throughput (connections, messages per second, sessions) | not yet measured |
| Recovery time (gateway drain and reconnect, database failover, dependency restoration) | not yet measured |
| Operational limits (see section 5) | not yet measured |

## 5. Operational limits

Limits are recorded only after they are measured.

| Limit | Status |
|---|---|
| Maximum concurrent WebSocket connections per gateway task | not yet measured |
| Handshake authentication cost under a reconnect storm (scrypt per handshake, see [ADR 0001](adr/0001-phase-0-1-decisions.md) open decisions) | not yet measured |
| Database connection pool pressure | not yet measured |
| Event Processor throughput per task (concurrency 10, batch 10) and inbound queue backlog under a reconnect storm | not yet measured |
| `dev` pause: ECS tasks at 0 and RDS stopped, so stations cannot connect and the ALBs return 503 until resume. Applies to `dev` only. See [DEV-PAUSE-RESUME](DEV-PAUSE-RESUME.md). | by design, resume time not measured |
| Shared AWS account quotas. All environments share one account ([ADR 0004](adr/0004-single-aws-account-environments.md)), so load tests on `dev` can consume quota that `prod` needs. Measure which quotas a load run uses before any large `dev` test. | not yet measured |

## 6. Evidence locations

- `tests/reliability` exists and holds [failures.test.ts](../tests/reliability/failures.test.ts), which checks failure behaviour. It does not record measurements. Evidence directories for measured runs, with stored run output, are planned.
- `tests/load` does not exist yet. Load profiles toward the targets in section 1 are planned.
- Each measured row links to the test that produced it and to where its run output is stored.

## 7. Maintenance rule

**R1.** A change to retry, idempotency, locking, timeout or capacity behaviour updates this file in the same pull request. Update the scenario rows, the retries table and any measured result the change invalidates. If nothing here is affected, say "not applicable" in the pull request description.
