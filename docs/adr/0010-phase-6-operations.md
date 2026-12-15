# ADR 0010: Phase 6 decisions (operations: telemetry, incidents, reconciliation, alarms)

## Status

Proposed

## Date

**Assumption:** the merge date of the pull request that adds this ADR. It becomes Accepted when the owner accepts it in that review.

## Deciders

**Assumption:** the repository owner, in pull request review. The three scope choices below (CloudWatch only, operator API without automatic escalation, detect-only reconciliation) were confirmed by the owner when the Phase 6 plan was agreed.

## Context

The system is built through Phase 5 and deployed to dev, but it cannot be operated. Verified in the repository:

- `packages/observability/src/index.ts` was only a pino logger with redaction. There was no OpenTelemetry, no metric, no trace propagation and no correlation ID.
- Terraform creates one CloudWatch log group per ECS service (`infrastructure/terraform/modules/ecs-service/main.tf`). There are no alarms, dashboards or SNS topics.
- Nothing records an operational problem. `POST /internal/commands/sweep` (called by the Coordinator's `SweepRunner`) moves overdue commands and expired reservations. `sessionCompleteness` (`packages/domain/sessions`) is computed when a session is read and never raises anything.
- The Coordinator uses the narrow database role `csms_coordinator` and changes domain state only through Control's API (ADR 0008, rule P1).
- The outbox row is written by Control and published later by the Coordinator in another process (ADR 0006, ADR 0008).
- Chargers send no trace context.

The architecture gate for Phase 6 ([architecture section 12](../architecture.md#12-implementation-phases-and-acceptance-gates)): incidents persist, traces join gateway, worker and domain, and queue and DLQ issues are visible.

## Decision

**D1. CloudWatch only.** Services emit OpenTelemetry (OTLP over HTTP) to an ADOT collector that runs as a sidecar container in every ECS task. The collector sends traces to X-Ray and metrics to CloudWatch. Logs keep going to CloudWatch Logs through the existing `awslogs` driver. There is no Grafana and no Prometheus. The collector is a new component, which is why this ADR exists. Locally the same collector image runs from `docker-compose.yml` and prints what it receives. Receivers, processors and the pipeline shape are shared (`infrastructure/config/otel-collector.yaml`); only the exporters differ, and that exception is written in `infrastructure/local/otel-collector.yaml` (rule E1). The AWS exporters are in `infrastructure/config/otel-collector-aws.yaml` and the sidecar is in `infrastructure/terraform/modules/ecs-service`; the two config files reach the sidecar as environment variables that the collector merges (`--config=env:...`). The sidecar is not an essential container and the application does not wait for it, so a collector failure loses telemetry and never a charging request.

**D2. Propagation is explicit.** Every app imports `src/telemetry.ts` first, which starts the SDK when `TELEMETRY_ENABLED=true` and does nothing otherwise. Trace context travels as W3C `traceparent` plus `x-correlation-id`:

| Hop | Carrier |
|---|---|
| Service to Control over HTTP | request headers (`tracedFetch`); Control starts a SERVER span for every request (`instrumentHttpServer`) |
| Gateway to Processor, Coordinator to job consumer | SQS message attributes (`traceparent`, `x-correlation-id`), so the envelope schema is unchanged |
| Request to the Coordinator's outbox publish step | nullable column `messaging.outbox_event.traceparent` (migration `0015`) |
| Coordinator to the owning gateway | optional `traceparent` and `correlationId` fields in the Redis wakeup hint |

A missing or malformed value starts a new trace and never fails a request. A correlation ID from outside is accepted only if it is 1 to 128 characters of `A-Za-z0-9._:-`; otherwise a new one is created. The pg, ioredis and AWS SDK instrumentations are registered for child spans. HTTP is traced by hand so the span names are route templates (`POST /internal/commands/:id/claim`), never URLs with IDs.

The outbox publish span is a **child** of the request's span (the stored `traceparent`), not a link. The publish happens later, but a parent gives one trace from the operator request to the claim, which is what an operator needs to read. The span records the actual publish time.

**D3. The gateway starts the trace.** The root span of a station-initiated call is `ocpp.call <Action>` (kind SERVER). Station ID, connection ID and OCPP message ID are span attributes.

**D4. Metric labels are a closed set.** Allowed: `service`, `messageType`, `ocppVersion`, `result`, `mode`, `outcome`, `category`, `state`, `type`, `severity`, `reason`, `loop`, `queue`, `route`. `route` was added with the HTTP duration metric: it is a route template (a few dozen values) or `unmatched`, never a URL. Station, session, transaction, command and token identifiers are never labels (architecture section 10). The helper in `packages/observability` rejects any other label: it throws outside production, and drops the label in production so telemetry cannot break a charging request. The catalogue is in [OBSERVABILITY](../OBSERVABILITY.md).

**D5. Gauges that read the database are emitted by one process.** The Coordinator polls a Control summary endpoint (`GET /internal/operations/summary`) and emits `csms.stations.offline`, `csms.incidents.open` and similar. Several Control replicas would otherwise report the same number several times.

**D6. Logs.** Structured pino JSON stays. A mixin adds `traceId`, `spanId` and `correlationId` to every line written inside a span. Every line that reports a state change has a stable `event` name from [OBSERVABILITY](../OBSERVABILITY.md). Redaction of RFID tags, group tokens, passwords and authorization headers is unchanged.

**D7. Sampling.** Parent-based. A root trace is recorded with probability `TELEMETRY_SAMPLE_RATIO` (default 1, which is what dev uses). A root span named `ocpp.call Heartbeat` uses `TELEMETRY_HEARTBEAT_SAMPLE_RATIO` (default 0.05), because every station sends it every few minutes and it is rarely interesting. Children follow their parent.

**D8. Incidents.** Operational incidents persist in PostgreSQL (schema `operation`, migration `0016`) with the lifecycle Open, Acknowledged, Resolved. There is no `Escalated` state and no timer: escalation is manual. Alerting is CloudWatch alarms to SNS. Initial types:

| Type | Raised when |
|---|---|
| `StationOffline` | no sign of life for `INCIDENT_STATION_OFFLINE_SECONDS` (default 900) |
| `StationFaulted` | a connector reports a fault (see D10) |
| `SessionStale` | an active session had no event for `INCIDENT_SESSION_STALE_SECONDS` (default 21600) |
| `SessionIncomplete` | a 2.0.1 session has a sequence gap, or an `Ended` behind a gap, for longer than `INCIDENT_SEQUENCE_GAP_GRACE_SECONDS` (default 600) |
| `CommandIndeterminate` | a command is `Indeterminate` |
| `ReservationUnknown` | a reservation charger status stays `Unknown` for `INCIDENT_RESERVATION_UNKNOWN_SECONDS` (default 900) |
| `InboxConflict` | the same idempotency key arrives with a different payload (ADR 0006) |

An unresolved incident (Open or Acknowledged) is unique per (type, subject), enforced by a partial unique index, so repeated detection and several replicas give one row. A detector resolves an unresolved incident of its type that no run saw since the current run started, with the actor `system`. Transitions use the optimistic row version (rule L2). An operator's resolution is final for one-off subjects (a command, a session, a reservation, a conflict) so a condition that never clears, such as an `Indeterminate` command, is not reopened after someone dealt with it; it is not final for stations and connectors. Severities are `warning` and `critical` (`SessionIncomplete` and `InboxConflict`). `InboxConflict` is raised where the conflict is detected and is resolved by an operator only. The thresholds are defaults chosen by the author and **not validated** against real stations or operators.

**D9. Reconciliation only detects.** Detectors run in Control (`POST /internal/operations/reconcile`) and a Coordinator loop calls them, safe on several replicas. They never close, infer or change a session, never fabricate an `Ended`, and write an audit log line for each action. Closing a session as `Inferred` is out of scope for this phase.

**D10. Fault semantics, from the stored data.** OCPP 1.6 `StatusNotification` stores `status`, `errorCode`, `info`, `vendorId` and `vendorErrorCode` (`ConnectorStatusUpdate`). `StationFaulted` is raised for status `Faulted` or any `errorCode` other than `NoError`. OCPP 2.0.1 stores only the connector status (`EvseConnectorStatusUpdate`), and `NotifyEvent`, which carries fault detail in 2.0.1, is a known unsupported action (ADR 0007 F5; `KNOWN_UNSUPPORTED` in `packages/ocpp-2.0.1/src/validation.ts`). So for 2.0.1 `StationFaulted` means connector status `Faulted` and carries no error detail. This ADR does not add `NotifyEvent`.

**D11. Alarms and dashboard (dev, Terraform `modules/observability`).** DLQ depth above 0 and oldest message age on both queues; `csms.outbox.oldest_age`; a stale heartbeat for each Coordinator loop (`csms.loop.last_success_timestamp`); the operational gauges missing; ECS running below desired; ALB 5xx; RDS CPU, connections and free storage; Redis memory; the availability SLI (metric math over `csms.ocpp.call.total`, good = accepted and denied, bad = a CALLERROR in category dependency or internal, or a timeout); critical incidents open for 30 minutes. Alarms notify one SNS topic. A dashboard groups the panels as P0 (operations), P1 (reliability), P2 (infrastructure). Every alarm and widget on a service metric uses a dimension set that `otel-collector-aws.yaml` declares, which a parity test checks. Thresholds are defaults and the availability alarm is an early warning, not a measurement of the 99.9% objective.

**D12. Numbers.** Migrations `0015` (outbox trace column) and `0016` (incidents). The previous numbers in the plan (`0013`, `0014`) were taken by Phase 5.

This ADR does not change the command state machine, the locking rules (ADR 0002), the repository ports (ADR 0003) or the number of deployable units: the collector is a sidecar of existing tasks.

## Alternatives considered

| Alternative | Why not chosen |
|---|---|
| Amazon Managed Prometheus and Grafana | More cost and setup than a single-account dev environment needs. The owner chose CloudWatch only. Can be added later because the services emit OTLP. |
| Auto-instrument HTTP and SQS and rely on it for propagation | The instrumentations patch libraries at load time and are sensitive to import order and to ESM. Explicit propagation is testable in-process and works the same without an SDK. Auto-instrumentation is still used for pg, ioredis and the AWS SDK child spans. |
| Span link instead of parent from the outbox row | A link needs a UI that follows links to read the whole flow. A parent keeps one trace. |
| Station ID as a metric label | Up to 10,000 stations would create 10,000 series per metric. |
| Emit database gauges from every Control replica | Duplicates and double counting. |
| Automatic escalation with a timer | The owner chose manual escalation. A timer needs its own sweep and rules for who is paged. |
| Detectors that close or infer sessions | Risks recording an end that never happened. The architecture forbids fabricating an end event. |
| Add `NotifyEvent` now for 2.0.1 fault detail | Out of scope for the phase, and a protocol change needs its own tests against the OCA schemas. |

## Consequences

- Every OCPP call, queue message and internal HTTP request can be followed by one trace ID, and every log line inside a span carries it.
- A gap in the trace is possible where context is lost: a message published by a release without tracing, a station reconnect, or a wakeup that Redis dropped. Redis wakeups are hints (ADR 0008), so the trace of a recovered command starts at the job or the reconnect.
- The collector sidecar uses memory in every task. The limit is set in the shared config (`memory_limiter`) and must be reflected in the ECS task sizing (task 9).
- A task that asked for 512 MiB gets 1024 MiB while the sidecar runs (Fargate sizes with 256 CPU units). That doubles the memory cost of four services in dev. Unmeasured: the sidecar's real memory use.
- ECS services take the telemetry at the next deploy, because Terraform ignores the service's task definition and CD registers the revisions (ADR 0005). The Terraform-made revision, with the sidecar, is what CD copies. The metrics, traces and alarms have been planned (`terraform plan` against the dev state) but **not applied**, so nothing in AWS is verified: not the EMF output, the alarm expressions or the SNS delivery.
- The first apply replaces the four task definitions Terraform tracks. `skip_destroy` protects later replacements; the first one deregisters revisions that no service runs (dev, 2026-12-14).
- Telemetry cost in CloudWatch and X-Ray is unmeasured. **Assumption:** acceptable at dev volume (owner confirmation).
- Real-station tracing of 2.0.1 faults waits for `NotifyEvent` support.
- Documents updated with this ADR: [OBSERVABILITY](../OBSERVABILITY.md), [ENVIRONMENTS](../ENVIRONMENTS.md) section 9, [TESTING](../TESTING.md), `AGENTS.md`. RELIABILITY changes with the tasks that change reconciliation, thresholds and loops (tasks 7 and 10).

## Related

- [Architecture](../architecture.md) sections 7, 10 and 12
- [ADR 0006: Phase 2](0006-phase-2-authorized-session.md) (inbox and outbox)
- [ADR 0007: Phase 3](0007-phase-3-ocpp-201.md) (F5: unsupported 2.0.1 actions; T10: completeness)
- [ADR 0008: Phase 4](0008-phase-4-outbound-operations.md) (Coordinator, wakeups as hints)
- [ENVIRONMENTS](../ENVIRONMENTS.md) section 9 (rule E1)
