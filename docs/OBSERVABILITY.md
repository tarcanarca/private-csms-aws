# Observability

Conventions and catalogue for telemetry and operational incidents. Decisions and reasons: [ADR 0010](adr/0010-phase-6-operations.md).

**Status column.** "Built" means the code emits it today. "Planned (task N)" means the name is reserved here and the Phase 6 task that adds it is listed. Do not add a metric, event or incident type to the code without adding it here.

## 1. Where telemetry goes

| Signal | Path | Local |
|---|---|---|
| Traces | OTLP/HTTP to the collector, then X-Ray | collector `debug` exporter (`docker compose logs otel-collector`) |
| Metrics | OTLP/HTTP to the collector, then CloudWatch (EMF) | collector `debug` exporter |
| Logs | stdout, `awslogs` driver to `/csms/<service>` | `.local/logs/<service>.log` |

Telemetry is off unless `TELEMETRY_ENABLED=true`. `npm run local:up` sets it and starts the collector. Tests and `npm run dev:*` need no collector. In ECS, Terraform sets it on every service together with an ADOT collector sidecar (`telemetry_enabled`, default true in `environments/dev`); that takes effect at the next deploy because CD owns the task definition revisions (ADR 0005). **Status: planned, not applied to `dev`.**

| Variable | Default | Meaning |
|---|---|---|
| `TELEMETRY_ENABLED` | `false` | start the OpenTelemetry SDK |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://localhost:4318` | collector base URL |
| `OTEL_SERVICE_NAME` | the service's own name | `service.name` resource attribute |
| `TELEMETRY_SAMPLE_RATIO` | `1` | share of root traces recorded |
| `TELEMETRY_HEARTBEAT_SAMPLE_RATIO` | `0.05` | the same for root spans named `ocpp.call Heartbeat` |
| `TELEMETRY_METRIC_INTERVAL_MS` | `60000` | metric export interval (minimum 1000) |
| `SUMMARY_INTERVAL_MS` | `30000` | Coordinator only: how often the operational summary is read for the gauges |
| `RECONCILE_INTERVAL_MS` | `60000` | Coordinator only: how often Control's incident detectors run |
| `INCIDENT_STATION_OFFLINE_SECONDS` | `900` | Control: no sign of life for this long opens `StationOffline` |
| `INCIDENT_SESSION_STALE_SECONDS` | `21600` | Control: an active session with no event for this long opens `SessionStale` |
| `INCIDENT_SEQUENCE_GAP_GRACE_SECONDS` | `600` | Control: a stored `Ended` behind a missing seqNo is given this long to be filled before `SessionIncomplete` |
| `INCIDENT_RESERVATION_UNKNOWN_SECONDS` | `900` | Control: a reservation whose charger status stays `Unknown` this long opens `ReservationUnknown` |

## 2. Traces

| Span | Kind | Started by | Parent |
|---|---|---|---|
| `ocpp.call <Action>` | SERVER | Gateway, one per station CALL (an unsupported action is named `ocpp.call Unsupported`) | none (chargers send no context). Attributes: `ocpp.message_type`, `ocpp.version`, `ocpp.message_id`, `csms.station_id`, `csms.connection_id`, `ocpp.result` (`accepted`, `denied`, `callerror`, `timeout`), `ocpp.error_category`. A `callerror` or `timeout` marks the span failed |
| `<METHOD> <route template>` | CLIENT | `tracedFetch` in Gateway, Processor, Coordinator | the active span |
| `<METHOD> <route template>` | SERVER | Control, every request except `/healthz` and `/readyz` | the caller's `traceparent` |
| `sqs.publish inbound` | PRODUCER | Gateway publisher | the active span |
| `sqs.process` | CONSUMER | `QueueConsumer` (Processor and Coordinator) | the sender's span, from the message attributes. `csms.handle_result` is `ack`, `retry` or `reject`; only `reject` marks the span failed |
| `outbox.publish CommandRequested` | PRODUCER | Coordinator, one per outbox row | the request that wrote the row, from `outbox_event.traceparent`. `csms.published` says whether SQS accepted it |
| `command.wakeup publish` | PRODUCER | Coordinator job handler | the job's `sqs.process` |
| `command.wakeup` | CONSUMER | Gateway wakeup subscriber | the publisher, from the wakeup's `traceparent` |
| `command.deliver` | INTERNAL | Gateway | `command.wakeup`, or the connect that listed Queued commands |
| `command.send` | CLIENT | Gateway | `command.deliver`. `ocpp.settled` is the result of the CALL |
| pg, ioredis, AWS SDK | CLIENT | auto-instrumentation | the active span |

Span names are low-cardinality: route templates, never URLs or IDs. IDs are attributes. Verified by `tests/integration/phase6-tracing.test.ts` (parents and trace IDs of the StopTransaction and RemoteStart flows) and `packages/observability/src/tracing.test.ts`.

## 3. Metrics

Allowed labels: `service`, `messageType`, `ocppVersion`, `result`, `mode`, `outcome`, `category`, `state`, `type`, `severity`, `reason`, `loop`, `queue`, `route`. Anything else is rejected by `packages/observability/src/metrics.ts`. Names start with `csms.`. Units: `ms` for durations unless the unit column says otherwise, `s` for ages, `1` for counts. `service` is not used as a label: the SDK sets the `service.name` resource attribute on every metric.

Label values are fixed words. `messageType` is a supported OCPP action or `Unsupported` (a station can send any text as an action, so the raw name never becomes a label). `route` is a route template or `unmatched`.

| Metric | Type | Labels | Emitted by | Why | Status |
|---|---|---|---|---|---|
| `csms.ocpp.call.total` | counter | messageType, ocppVersion, mode (`sync`, `async`, `local`), result (`accepted`, `denied`, `callerror`, `timeout`), category (`protocol`, `dependency`, `internal`; only with `callerror` or `timeout`) | Gateway | Availability SLI. `denied` is a CALLRESULT whose decision is not `Accepted` (Boot `Pending` or `Rejected`, Authorize or StartTransaction not `Accepted`); it is a valid answer. `protocol` is a station's own mistake. Good events: `accepted`, `denied`. Eligible events: all except `callerror` with category `protocol` | Built |
| `csms.ocpp.call.duration` | histogram, ms | same as above | Gateway | The sync budget of the Gateway to Control call, from CALL arrival to the reply being ready | Built |
| `csms.gateway.sockets.active` | gauge | none | Gateway | Autoscaling input (architecture section 9) | Built |
| `csms.gateway.connections.total` | counter | outcome (`connected`, `disconnected`, `rejected`), ocppVersion (not on `rejected`), reason | Gateway | Connect and disconnect rate, reconnect storms. Disconnect reasons: `normal` (1000, 1001, 1005), `superseded` (4000), `abnormal`. Rejection reasons: `bad_station_id`, `no_subprotocol`, `insecure_transport`, `credentials_missing`, `auth_failed`, `auth_unavailable`, `draining` | Built |
| `csms.gateway.event_loop_lag` | gauge, ms | none | Gateway | p99 event-loop delay since the last collection. Autoscaling input | Built |
| `csms.sqs.enqueue.failures` | counter | queue (`inbound`) | Gateway (publisher) | The case where we refuse to acknowledge | Built |
| `csms.redis.lease.renew_failures` | counter | none | Gateway | Redis health for ownership | Built |
| `csms.redis.lease.conflicts` | counter | none | Gateway | A lease found superseded: fencing in action | Built |
| `csms.inbound.message.age` | histogram, s | queue (`inbound`) | Processor | Queue delay SLI: time from the Gateway receiving the CALL (`receivedAt`) to a processing attempt starting. A retried message is recorded again. A negative age (clock skew) is recorded as 0 | Built |
| `csms.inbound.outcome` | counter | outcome (`applied`, `duplicate`, `stale`, `no_transaction`, `buffered` from Control; `retry`; `poison`) | Processor | Duplicates, retries, messages bound for the DLQ | Built |
| `csms.inbox.payload_conflict` | counter | none | Control | A conflicting duplicate (422). Task 7 also raises `InboxConflict` | Built |
| `csms.http.server.duration` | histogram, ms | route, result (`2xx`, `3xx`, `4xx`, `5xx`) | Control (any Fastify service using `instrumentHttpServer`) | Request latency by route. Health checks are excluded | Built |
| `csms.db.pool.active`, `csms.db.pool.waiting` | gauge | none | Control, Coordinator | Pool pressure: connections checked out, requests queued | Built |
| `csms.lock.station.wait` | histogram, ms | none | Control | Time `lockStation()` took, including waiting for the row lock (L1) | Built |
| `csms.lock.optimistic.conflicts` | counter | type (`access`, `command`, `reservation`, `incident`) | Control | An optimistic update found a newer row version (L2). Not every conflict is retried | Built |
| `csms.seq_gap.detected` | counter | none | Control | A 2.0.1 TransactionEvent was buffered behind a missing Started or seqNo. Counts events, not gaps | Built |
| `csms.command.terminal` | counter | state | Control (persistence) | Commands reaching a terminal state, counted where the row changes | Built |
| `csms.command.dispatch_to_completion` | histogram, s | none | Control (persistence) | Command delivery SLI: time from dispatch to observed completion | Built |
| `csms.sweep.moved` | counter | category (`expired`, `indeterminate`, `failed`, `reservations_expired`) | Coordinator | What the sweep closed | Built |
| `csms.loop.last_success_timestamp` | gauge, s | loop (`outbox`, `sweep`, `jobs`, `summary`, `reconcile`) | Coordinator | Unix time of the last tick that did not throw. A silent loop is otherwise invisible. Set when the loop starts, so a stuck first tick shows as growing age | Built |
| `csms.outbox.unpublished`, `csms.outbox.oldest_age` | gauge, 1 and s | none | Coordinator, from `GET /internal/operations/summary` | A stuck outbox. Counts `CommandRequested` rows only. Age is 0 when nothing is waiting | Built |
| `csms.stations.offline` | gauge | none | Coordinator, from the summary | P0: Accepted stations seen before and not within two heartbeat intervals. A station never seen is not counted | Built |
| `csms.sessions.incomplete` | gauge | none | Coordinator, from the summary | P0: 2.0.1 sessions whose stored `Ended` is not applied | Built |
| `csms.reservations.pending_unsynced` | gauge | none | Coordinator, from the summary | P0: reservations the charger has not confirmed or cancelled | Built |
| `csms.incidents.open` | gauge | type, severity | Coordinator, from the summary | P0: unresolved (Open or Acknowledged) incidents | Built |
| `csms.incidents.opened` | counter | type, severity | Control | Incidents opened by a detector or by an event | Built |
| `csms.incidents.resolved` | counter | type, outcome (`system`, `operator`) | Control | Incidents resolved by a detector (the condition cleared) or by an operator | Built |

The Coordinator's gauges come from one summary read every `SUMMARY_INTERVAL_MS` (default 30000). If the read keeps failing, the gauges stop reporting after three intervals instead of repeating a stale value, and the "missing data" alarm (task 9) fires.

From AWS, used by alarms and not re-emitted: SQS `ApproximateAgeOfOldestMessage` and DLQ depth, ALB 5xx, ECS desired and running count, RDS CPU, connections, free storage and failover, ElastiCache health.

## 4. Logs

JSON, one object per line, `service` on every line. Inside a span the logger adds `traceId`, `spanId` and, once a correlation ID exists, `correlationId`. Other fields used for context: `stationId`, `ocppMessageId`, `connectionEpoch`, `sessionId`, `commandId`. Never logged: raw RFID tags, driver group tokens, passwords, authorization headers (redaction in `createLogger`).

`event` names (stable; for Logs Insights queries):

| `event` | Level | When | Status |
|---|---|---|---|
| `ocpp.call.completed` | info (debug for Heartbeat) | one per station CALL that was answered with a CALLRESULT; fields `messageType`, `ocppMessageId`, `result`, `durationMs` | Built |
| `ocpp.call.failed` | warn (info when `category` is `protocol`) | the CALL was answered with a CALLERROR; adds `category` and `errorCode` | Built |
| `gateway.connected`, `gateway.disconnected` | info | a station WebSocket opened or closed (`code` on close) | Built |
| `inbound.rejected` | error | a queue message was refused for good (`reason`: `invalid_envelope`, `refused_by_control`); it goes to the DLQ after `maxReceiveCount` receives | Built |
| `inbox.payload_conflict` | warn | same idempotency key, different payload | Built |
| `command.claim_rejected` | warn (info for `not_claimable`, `capability_pending`) | a claim lost to fencing or state; field `reason` | Built |
| `reconcile.completed` | info | a detector run opened or resolved incidents; fields `opened`, `resolved`, `byType`. Nothing is logged for a run that changed nothing | Built |
| `incident.opened` | info | an incident was opened (audit); fields `incidentId`, `type`, `severity`, `subject`, `stationId`, `actor` (`system`) | Built |
| `incident.acknowledged`, `incident.resolved` | info | an incident changed state (audit); `actor` is `system` or the name an operator gave, and a resolution carries `reason`. A repeated request that changes nothing logs nothing | Built |
| `incident.raise_failed` | error | an `InboxConflict` could not be recorded (the 422 answer is not affected) | Built |

## 5. Incidents

Decisions: [ADR 0010 D8 to D10](adr/0010-phase-6-operations.md). An incident is a row in `operation.incident` (migration `0016`). Lifecycle: Open, Acknowledged, Resolved. Resolved is final: a condition that returns opens a new incident. Escalation is manual.

| Type | Severity | Subject | Opened when | Cleared by |
|---|---|---|---|---|
| `StationOffline` | warning | station id | an Accepted station was seen before and its last sign of life is older than `INCIDENT_STATION_OFFLINE_SECONDS`. A station never seen is not an outage | a detector, when the station is seen again |
| `StationFaulted` | warning | `<station>/connector/<n>` (1.6), `<station>/evse/<e>/<c>` (2.0.1) | 1.6: connector status `Faulted` or an `errorCode` other than `NoError`. 2.0.1: connector status `Faulted` only, with no error detail (`NotifyEvent` is not supported) | a detector, when the connector reports a healthy status |
| `SessionStale` | warning | session id | an Active session had no event for `INCIDENT_SESSION_STALE_SECONDS`. Last activity is the newest of the session row, the newest meter sample (its charger-side time) and, for 2.0.1, the newest stored event. A station with a clock far ahead can hide staleness | a detector, when the session ends or sends something |
| `SessionIncomplete` | critical | `<station>/<transactionId>` | a 2.0.1 `Ended` is stored but not applied because an earlier seqNo is missing, and it was received more than `INCIDENT_SEQUENCE_GAP_GRACE_SECONDS` ago | a detector, when the gap fills |
| `CommandIndeterminate` | warning | command id | a command is `Indeterminate` | a detector, if the command leaves that state; otherwise an operator |
| `ReservationUnknown` | warning | reservation id | the charger status of a reservation is `Unknown` and has been for `INCIDENT_RESERVATION_UNKNOWN_SECONDS` | a detector, when it is no longer `Unknown`; otherwise an operator |
| `InboxConflict` | critical | idempotency key | an inbound event reused a key with a different payload (answered 422, dead-lettered). Raised where it happens, not by a detector | an operator only |

Rules:

- **One unresolved incident per type and subject**, enforced by a partial unique index. Detecting the same condition again only refreshes `lastSeenAt` and `details`, whatever number of Coordinator or Control replicas run.
- **A detector resolves** an unresolved incident of its type that no run saw since the current run started, with `resolvedBy: "system"` and `resolution: "condition cleared"`. An acknowledged incident is resolved the same way.
- **An operator's resolution is final** for one-off subjects (a command, a session, a reservation, a conflict): the detector does not reopen them while the condition holds. It is not final for a station or connector, because a second outage is news.
- **Reconciliation only detects.** The detectors read facts and write incidents. They never close, infer or change a session, command, reservation or station. `tests/integration/phase6-incidents.test.ts` snapshots those tables before and after a run.
- **Details** hold ids, counters and timestamps. Never a raw RFID tag, driver group token or text a station sent.

Operator API (operator token). The shared token names no person, so `actor` (1 to 64 characters of letters, digits and `. _ @ -`, default `operator`) is for the audit trail only.

| Request | Meaning |
|---|---|
| `GET /api/v1/incidents?state=&type=&severity=&stationId=&limit=&before=` | Newest first. `limit` 1 to 200 (default 50). `before` is the opaque `nextBefore` of the previous page. Unknown values are 400 |
| `GET /api/v1/incidents/:id` | One incident; 404 if unknown |
| `POST /api/v1/incidents/:id/acknowledge` body `{ actor? }` | Open to Acknowledged. Repeating it changes nothing (200). A resolved incident is 409 `incident_resolved` |
| `POST /api/v1/incidents/:id/resolve` body `{ reason, actor? }` | To Resolved. `reason` is 1 to 500 characters. Repeating it changes nothing: the first reason stands |

Internal: `POST /internal/operations/reconcile` runs the detectors once (the Coordinator calls it every `RECONCILE_INTERVAL_MS`). Resolving by hand a condition that still holds (an offline station) is followed by a new incident at the next run; acknowledge it to say "known".

## 6. Alarms and dashboard (Terraform, `modules/observability`)

One SNS topic `csms-<env>-alerts` receives ALARM and OK from every alarm. `alert_email` (Terraform variable, default none) subscribes an address; the recipient must confirm the email. The topic is not encrypted with a customer-managed key, because CloudWatch alarms cannot publish to a topic that uses the AWS-managed key; the messages hold alarm names and numbers.

Thresholds are the author's defaults and have not been tested against load. **Status: planned, not applied to `dev`; no alarm has fired in AWS.**

| Alarm | Fires when | Why |
|---|---|---|
| `...-<queue>-dlq-not-empty` (inbound, command) | a message is in the dead-letter queue (1 minute) | A dead-lettered message is a failed event. Runbook: [RUNBOOK-DLQ](RUNBOOK-DLQ.md) |
| `...-<queue>-queue-oldest-message-age` | the oldest message is over 300 s old, three minutes in a row | A stuck or absent consumer |
| `...-outbox-oldest-age` | `csms.outbox.oldest_age` over 120 s, three minutes in a row | The outbox publisher is stuck or SQS refuses its messages |
| `...-coordinator-loop-<loop>-stale` (outbox, sweep, summary, reconcile) | `TIME() - csms.loop.last_success_timestamp` over 300 s for two periods, or no data | A Coordinator loop hangs or keeps failing |
| `...-operational-metrics-missing` | `csms.outbox.unpublished` reports nothing for five minutes | The Coordinator, Control or the telemetry sidecar is down. The other operational alarms cannot be trusted meanwhile |
| `...-critical-incidents-open` | an open critical incident (`SessionIncomplete`, `InboxConflict`) for 30 minutes | P0: something that can mean a lost or contradictory record is not being handled |
| `...-availability-sli` | under 99% of eligible calls got a timely, valid answer in 5 minutes, with at least 20 calls | An early warning for the 99.9% objective. It does not measure the objective |
| `...-<service>-running-below-desired` | desired minus running tasks is above 0 for 5 minutes (Container Insights) | A crash loop or a failed deployment |
| `...-<public\|internal>-alb-5xx` | at least 10 5xx answers in 5 minutes | The load balancer or its targets are failing |
| `...-db-cpu`, `...-db-storage`, `...-db-connections` | CPU over 80%, free storage under 2 GiB, over 60 connections | Database pressure |
| `...-redis-memory-<n>` | memory over 80% | With `noeviction` a full cache rejects writes (ADR 0008 D2) |

While `dev` is paused (`paused = true`) the alarms that would fire because everything is stopped treat missing data as fine; the other alarms keep their meaning. The dashboard `csms-<env>` has three sections: P0 (offline stations, sessions and reservations needing attention, open incidents by type, outbox, incidents opened and resolved), P1 (availability SLI, calls by result, time to answer, inbound outcomes and age, queues and DLQs, loop heartbeats, commands and sweep, contention, gateway sockets) and P2 (ECS, load balancers, PostgreSQL, Redis).

**How the metric names map to CloudWatch.** The sidecar writes EMF records; the dimension sets that exist are the `metric_declarations` in `infrastructure/config/otel-collector-aws.yaml`. An alarm or widget asking for a dimension set that is not declared would show no data. `tests/parity/otel-collector.test.ts` checks every dimension set used in `modules/observability` against those declarations. It does not check what CloudWatch does with the records: that needs an apply (not done).

## 7. Rules for changing telemetry

1. Add the metric, span or event to this file in the same pull request.
2. A new metric label needs an ADR, because it changes the cost model. The allowed set is `ALLOWED_METRIC_LABELS` in `packages/observability/src/metrics.ts`.
3. Per-entity detail goes into logs and span attributes, never into labels.
4. A change to the collector pipeline is made in `infrastructure/config/otel-collector.yaml` (shared), `otel-collector-aws.yaml` or `infrastructure/local/otel-collector.yaml` (exporters) and checked by `tests/parity/otel-collector.test.ts` (rule E1).
5. A new alarm or widget on a service metric needs its dimension set in `otel-collector-aws.yaml` in the same pull request.
