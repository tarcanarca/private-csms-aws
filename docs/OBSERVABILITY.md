# Observability

Conventions and catalogue for telemetry and operational incidents. Decisions and reasons: [ADR 0010](adr/0010-phase-6-operations.md).

**Status column.** "Built" means the code emits it today. "Planned (task N)" means the name is reserved here and the Phase 6 task that adds it is listed. Do not add a metric, event or incident type to the code without adding it here.

## 1. Where telemetry goes

| Signal | Path | Local |
|---|---|---|
| Traces | OTLP/HTTP to the collector, then X-Ray | collector `debug` exporter (`docker compose logs otel-collector`) |
| Metrics | OTLP/HTTP to the collector, then CloudWatch (EMF) | collector `debug` exporter |
| Logs | stdout, `awslogs` driver to `/csms/<service>` | `.local/logs/<service>.log` |

Telemetry is off unless `TELEMETRY_ENABLED=true`. `npm run local:up` sets it and starts the collector. Tests and `npm run dev:*` need no collector.

| Variable | Default | Meaning |
|---|---|---|
| `TELEMETRY_ENABLED` | `false` | start the OpenTelemetry SDK |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://localhost:4318` | collector base URL |
| `OTEL_SERVICE_NAME` | the service's own name | `service.name` resource attribute |
| `TELEMETRY_SAMPLE_RATIO` | `1` | share of root traces recorded |
| `TELEMETRY_HEARTBEAT_SAMPLE_RATIO` | `0.05` | the same for root spans named `ocpp.call Heartbeat` |
| `TELEMETRY_METRIC_INTERVAL_MS` | `60000` | metric export interval (minimum 1000) |
| `SUMMARY_INTERVAL_MS` | `30000` | Coordinator only: how often the operational summary is read for the gauges |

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
| `csms.lock.optimistic.conflicts` | counter | type (`access`, `command`, `reservation`) | Control | An optimistic update found a newer row version (L2). Not every conflict is retried | Built |
| `csms.seq_gap.detected` | counter | none | Control | A 2.0.1 TransactionEvent was buffered behind a missing Started or seqNo. Counts events, not gaps | Built |
| `csms.command.terminal` | counter | state | Control (persistence) | Commands reaching a terminal state, counted where the row changes | Built |
| `csms.command.dispatch_to_completion` | histogram, s | none | Control (persistence) | Command delivery SLI: time from dispatch to observed completion | Built |
| `csms.sweep.moved` | counter | category (`expired`, `indeterminate`, `failed`, `reservations_expired`) | Coordinator | What the sweep closed | Built |
| `csms.loop.last_success_timestamp` | gauge, s | loop (`outbox`, `sweep`, `jobs`, `summary`) | Coordinator | Unix time of the last tick that did not throw. A silent loop is otherwise invisible. Set when the loop starts, so a stuck first tick shows as growing age | Built |
| `csms.outbox.unpublished`, `csms.outbox.oldest_age` | gauge, 1 and s | none | Coordinator, from `GET /internal/operations/summary` | A stuck outbox. Counts `CommandRequested` rows only. Age is 0 when nothing is waiting | Built |
| `csms.stations.offline` | gauge | none | Coordinator, from the summary | P0: Accepted stations seen before and not within two heartbeat intervals. A station never seen is not counted | Built |
| `csms.sessions.incomplete` | gauge | none | Coordinator, from the summary | P0: 2.0.1 sessions whose stored `Ended` is not applied | Built |
| `csms.reservations.pending_unsynced` | gauge | none | Coordinator, from the summary | P0: reservations the charger has not confirmed or cancelled | Built |
| `csms.incidents.open` | gauge | type, severity | Coordinator, from the summary | P0: open incidents | Planned (task 6); the summary already carries the field, empty until then |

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
| `reconcile.action` | info | every action a detector took (audit) | Planned (task 7) |
| `incident.opened`, `incident.acknowledged`, `incident.resolved` | info | every incident transition (audit); fields `incidentId`, `type`, `severity`, `actor` | Planned (tasks 7, 8) |

## 5. Incidents

Types, lifecycle, thresholds and deduplication: [ADR 0010 D8 to D10](adr/0010-phase-6-operations.md). Status of the code: not built (tasks 6 to 8).

## 6. Rules for changing telemetry

1. Add the metric, span or event to this file in the same pull request.
2. A new metric label needs an ADR, because it changes the cost model. The allowed set is `ALLOWED_METRIC_LABELS` in `packages/observability/src/metrics.ts`.
3. Per-entity detail goes into logs and span attributes, never into labels.
4. A change to the collector pipeline is made in `infrastructure/config/otel-collector.yaml` and checked by `tests/parity/otel-collector.test.ts` (rule E1).
