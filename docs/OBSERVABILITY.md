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

## 2. Traces

| Span | Kind | Started by | Parent |
|---|---|---|---|
| `ocpp.call <Action>` | SERVER | Gateway, one per station CALL | none (chargers send no context). Attributes: `ocpp.message_type`, `ocpp.version`, `ocpp.message_id`, `csms.station_id`, `csms.connection_id`, `ocpp.reply` |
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

Allowed labels: `service`, `messageType`, `ocppVersion`, `result`, `mode`, `outcome`, `category`, `state`, `type`, `severity`, `reason`, `loop`, `queue`. Anything else is rejected by `packages/observability/src/metrics.ts`. Names start with `csms.`. Units: `ms` for durations, `s` for ages, `1` for counts.

| Metric | Type | Labels | Emitted by | Why | Status |
|---|---|---|---|---|---|
| `csms.ocpp.call.duration` | histogram | messageType, ocppVersion, mode, result | Gateway | Availability SLI and the sync budget of the Gateway to Control call | Planned (task 4) |
| `csms.ocpp.call.total` | counter | messageType, ocppVersion, mode, result | Gateway | Availability SLI | Planned (task 4) |
| `csms.gateway.sockets.active` | gauge | none | Gateway | Autoscaling input (architecture section 9) | Planned (task 4) |
| `csms.gateway.connections.total` | counter | ocppVersion, reason | Gateway | Connect and disconnect rate, reconnect storms | Planned (task 4) |
| `csms.gateway.event_loop_lag` | histogram | none | Gateway | Autoscaling input | Planned (task 4) |
| `csms.sqs.enqueue.failures` | counter | queue | Gateway | The case where we refuse to acknowledge | Planned (task 4) |
| `csms.redis.lease.renew_failures`, `csms.redis.lease.conflicts` | counter | none | Gateway | Fencing and Redis health | Planned (task 4) |
| `csms.inbound.message.age` | histogram | queue | Processor | Queue delay SLI, from `receivedAt` | Planned (task 4) |
| `csms.inbound.outcome` | counter | outcome (`applied`, `duplicate`, `retry`, `poison`) | Processor | Duplicates, retries, DLQ-bound messages | Planned (task 4) |
| `csms.inbox.payload_conflict` | counter | none | Control | A conflicting duplicate, also raises `InboxConflict` | Planned (task 4) |
| `csms.http.server.duration` | histogram | result | Control | Request latency | Planned (task 5) |
| `csms.db.pool.wait`, `csms.db.pool.active` | histogram, gauge | none | Control | Pool pressure | Planned (task 5) |
| `csms.lock.station.wait` | histogram | none | Control | Contention on `lockStation()` (L1) | Planned (task 5) |
| `csms.lock.optimistic.retries` | counter | type | Control | Contention on optimistic updates (L2) | Planned (task 5) |
| `csms.seq_gap.detected` | counter | none | Control | Transaction-completeness SLI | Planned (task 5) |
| `csms.outbox.unpublished`, `csms.outbox.oldest_age` | gauge | none | Coordinator | A stuck outbox | Planned (task 5) |
| `csms.loop.last_success_timestamp` | gauge | loop | Coordinator | A silent loop | Planned (task 5) |
| `csms.sweep.moved` | counter | category | Coordinator | What the sweep closed | Planned (task 5) |
| `csms.command.terminal` | counter | state | Coordinator | Command outcome mix | Planned (task 5) |
| `csms.command.ack_to_completion` | histogram | none | Coordinator | Command delivery SLI | Planned (task 5) |
| `csms.stations.offline` | gauge | none | Coordinator, from `GET /internal/operations/summary` | P0: offline chargers | Planned (task 5) |
| `csms.sessions.incomplete` | gauge | none | Coordinator, from the summary | P0: incomplete sessions | Planned (task 5) |
| `csms.reservations.pending_unsynced` | gauge | none | Coordinator, from the summary | P0: reservations the charger has not confirmed | Planned (task 5) |
| `csms.incidents.open` | gauge | type, severity | Coordinator, from the summary | P0: open incidents | Planned (task 6) |

From AWS, used by alarms and not re-emitted: SQS `ApproximateAgeOfOldestMessage` and DLQ depth, ALB 5xx, ECS desired and running count, RDS CPU, connections, free storage and failover, ElastiCache health.

## 4. Logs

JSON, one object per line, `service` on every line. Inside a span the logger adds `traceId`, `spanId` and, once a correlation ID exists, `correlationId`. Other fields used for context: `stationId`, `ocppMessageId`, `connectionEpoch`, `sessionId`, `commandId`. Never logged: raw RFID tags, driver group tokens, passwords, authorization headers (redaction in `createLogger`).

`event` names (stable; for Logs Insights queries):

| `event` | Level | When | Status |
|---|---|---|---|
| `ocpp.call.completed` | info | after every station CALL; fields `messageType`, `result`, `durationMs` | Planned (task 4) |
| `ocpp.call.failed` | warn | a CALLERROR was sent; field `errorCode` | Planned (task 4) |
| `inbox.payload_conflict` | warn | same idempotency key, different payload | Planned (task 4) |
| `command.claim_rejected` | warn | a claim lost to fencing or state | Planned (task 4) |
| `reconcile.action` | info | every action a detector took (audit) | Planned (task 7) |
| `incident.opened`, `incident.acknowledged`, `incident.resolved` | info | every incident transition (audit); fields `incidentId`, `type`, `severity`, `actor` | Planned (tasks 7, 8) |

## 5. Incidents

Types, lifecycle, thresholds and deduplication: [ADR 0010 D8 to D10](adr/0010-phase-6-operations.md). Status of the code: not built (tasks 6 to 8).

## 6. Rules for changing telemetry

1. Add the metric, span or event to this file in the same pull request.
2. A new metric label needs an ADR, because it changes the cost model. The allowed set is `ALLOWED_METRIC_LABELS` in `packages/observability/src/metrics.ts`.
3. Per-entity detail goes into logs and span attributes, never into labels.
4. A change to the collector pipeline is made in `infrastructure/config/otel-collector.yaml` and checked by `tests/parity/otel-collector.test.ts` (rule E1).
