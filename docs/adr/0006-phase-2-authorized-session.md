# ADR 0006: Phase 2 decisions (authorized session, OCPP 1.6J)

## Status

Accepted

## Date

2026-12-02

## Deciders

Project owner (Phase 2 implementation plan approved 2026-12-02).

## Context

[Architecture](../architecture.md) section 12 defines Phase 2 as an authorized session with the acceptance gate "one consistent session; duplicate async input causes no duplicate effects; lost sync response recovery". Phase 1 left connectivity in gateway memory only ([ADR 0001](0001-phase-0-1-decisions.md) A2) and did not settle how other services touch the outbox (A7). Phase 2 is delivered in five pull requests; this ADR records the decisions for all of them. Each section says which pull request implements it.

## Decision

### C. Persisted connectivity (resolves ADR 0001 A2; PR 1)

1. Gateways report `connected`, `heartbeat` and `disconnected` to `POST /internal/stations/:id/connectivity` with `{event, connectionId, at}`. `at` is the gateway clock.
2. Reports are best-effort. They never block or change an OCPP reply, are not retried, and a failure is logged and dropped. `heartbeat` (any inbound frame) is sent at most once per 60 s per connection (`CONNECTIVITY_THROTTLE_MS`), with a 2 s timeout (`CONNECTIVITY_TIMEOUT_MS`). On drain the gateway waits for reports already started.
3. Control applies a report with one atomic `UPDATE` and no row lock. `last_seen_at` uses `GREATEST`, so it never moves back. `connected` replaces `connected_connection_id` unless a newer connectivity change was already applied. `disconnected` clears it only when the connection id matches, so a stale disconnect after a reconnect through another replica changes nothing.
4. `StationView.online` is derived, not stored: last seen within 2 × the heartbeat interval. `lastSeenAt` is returned as well.
5. `connected_connection_id` is bookkeeping, not ownership. Cross-instance routing and fencing stay in Phase 4 (Redis lease and epoch).

### P. Repository port (implements ADR 0003; PR 1)

`StationRepository` and `StationTx` live in `packages/domain/stations`. `lockStation` is reachable only through `StationTx`; its SQL is unchanged (ADR 0002).

### A. Access and Authorize (PR 2)

1. `packages/domain/access` holds `decideAuthorization` and the `AccessRepository` port. Tables `access.driver` and `access.id_tag`.
2. Tags are normalized to upper case before hashing, because the OCPP 1.6 IdToken is case-insensitive. The hint shows the last four characters of the normalized tag, or `****` for tags of four characters or fewer.
3. Block, unblock and deactivate use optimistic `row_version` (L2); a stale version returns 409 `version_conflict`.
4. Authorize is synchronous and read-only: 5 s gateway timeout, no retry, CALLERROR `InternalError` on failure. After a `Rejected` boot on the connection, every action except BootNotification gets `SecurityError`.

### S. StartTransaction and the outbox (PR 3; resolves ADR 0001 A7)

1. StartTransaction is synchronous (5 s gateway timeout, `START_TRANSACTION_TIMEOUT_MS`, no gateway retry). The reply exists only after COMMIT.
2. `session.charging_session` has an internal UUID and a `transaction_id` from an `integer` sequence (OCPP 1.6 chargers commonly store it as int32). Sequence gaps (rolled back or conflicting inserts) are expected.
3. Natural key `UNIQUE (station_id, connector_id, id_tag_hash, started_at, meter_start_wh)`. Control runs `INSERT ... ON CONFLICT DO NOTHING RETURNING`; on conflict it reads the stored row and returns its `transactionId` and `authorization_status`. A resend with a new message id, on a new connection, or through another replica therefore returns the same answer and writes nothing. Concurrent identical starts serialize on the unique index; no row lock is taken.
4. The returned status is the one stored at first start. A tag blocked between the start and its resend does not change the resend's answer.
5. StartTransaction always creates the session. A non-Accepted tag is stored as `authorization_status = 'Invalid'`; the station is expected to stop the transaction (OCPP 1.6 behaviour).
6. A `SessionStarted` row in `messaging.outbox_event` is written in the same transaction, only for a new session. It carries no tag and no tag hash.
7. **A7 resolution.** Only Charging Control writes outbox rows, always inside the domain transaction. The Phase 4 Coordinator is the only other component that may access `messaging.outbox_event`, to claim, publish and mark rows. No publisher exists in Phase 2, so rows accumulate unpublished.
8. StartTransaction creates the `station.connector` row if it does not exist.

### Q. Async pipeline (PR 4)

1. **Transport.** One SQS Standard queue `csms-<env>-inbound` with a DLQ. ElasticMQ emulates it locally and in CI. AWS SDK v3 (`@aws-sdk/client-sqs`).
2. **Enqueue-before-ack.** For StatusNotification, MeterValues and StopTransaction the gateway validates the OCPP payload, builds a canonical envelope (`packages/contracts`), and replies only after `SendMessage` succeeded (3 s, `PUBLISH_TIMEOUT_MS`). A publish failure returns CALLERROR `InternalError`, so the station retries. Payloads that pass the OCPP schema but exceed platform limits get `PropertyConstraintViolation` instead of being dead-lettered later. The StopTransaction `idTag` is dropped; raw tags never go on the queue.
3. **Idempotency key** `<ocppVersion>:<stationId>:<connectionId>:<ocppMessageId>:<eventType>`. The payload hash is SHA-256 of canonical JSON (sorted keys) of event type, station and payload.
4. **Event Processor** (`apps/charging-event-processor`): 20 s long poll, batch 10, concurrency 10, delete only after Control returned 2xx. 409 (unknown transaction), 5xx, other 4xx, network errors and timeouts (10 s) are retried with visibility backoff `min(2 s × 2^(receives-1), 300 s)`. 400 and 422 and unparseable envelopes are rejected: they get the same backoff (a visibility of 0 caused a hot loop against Control, and an endless one on a queue without a DLQ), and the redrive policy moves them to the DLQ after `maxReceiveCount` receives, about 62 s after the first failure. The processor refuses to start on a queue without a `RedrivePolicy`. On stop it lets the last long poll finish and releases what it returned (visibility 0); aborting the poll let the queue hide a message for the full 60 s visibility timeout.
5. **Inbox.** `messaging.inbox(idempotency_key PK, event_type, payload_hash, outcome, processed_at)`. Inbox row, domain effect and outbox row commit in one transaction. Same key and hash: `duplicate`, no effect. Same key, different hash: 422 `conflicting_event`. A concurrent duplicate waits on the primary key and then sees the committed row.
6. **StatusNotification** creates the connector if needed and updates status only when its timestamp (station clock, or gateway receive time when absent) is strictly newer; otherwise the outcome is `stale`.
7. **MeterValues** are flattened into samples and deduplicated on `UNIQUE (session_id, fingerprint)`, the fingerprint being SHA-256 of the normalized sample (instant in UTC, measurand defaulting to `Energy.Active.Import.Register`). Readings arriving after the stop are retained. MeterValues without `transactionId` are acknowledged with outcome `no_transaction` and not stored in Phase 2.
8. **StopTransaction** for an `Active` session completes it with an optimistic update guarded by `state = 'Active'` and `row_version` (L2) and writes one `SessionEnded` outbox row. For a `Completed` session the same meter value and instant is a `duplicate`; anything else is a 422 conflict. `transactionData` samples are stored like MeterValues. Energy is `meter_stop - meter_start`.
9. **Unknown transaction** in MeterValues or StopTransaction: 409 `unknown_transaction`, nothing is stored (the inbox row rolls back), retried, then dead-lettered (F2). A redrive after the start is known applies it.
10. **StopTransaction reply** is `{}`. `idTagInfo` is optional in OCPP 1.6 and is omitted because the stop is processed asynchronously.

### R. Read API (PR 4)

`GET /api/v1/sessions` (newest first by `transactionId`, filters `stationId`, `state`, cursor `before`), `GET /api/v1/sessions/:id` (meter readings, `energyWh`, `completeness` `Active` or `Complete`), `GET /api/v1/stations/:id/connectors`. For an active session `energyWh` is the latest phase-less `Energy.Active.Import.Register` reading in Wh or kWh minus `meterStart`, or null.

### I. Infrastructure (PR 5)

1. `modules/queue`: SQS Standard queue and DLQ, settings from `infrastructure/config/inbound-queue.json`, shared with the local ElasticMQ queue and the test queues (rule E1, [ENVIRONMENTS](../ENVIRONMENTS.md) section 9): SSE-SQS, visibility 60 s, `maxReceiveCount` 5, retention 4 days (DLQ 14 days), 20 s receive wait, DLQ redrive allowed only from its source queue. `dev` instance: `csms-dev-inbound`.
2. `modules/ecs-service` supports a service without a listener (`container_port = null`: no port mapping, no ingress) and task-role policy statements.
3. Task roles: gateway `sqs:SendMessage` only; processor `ReceiveMessage`, `DeleteMessage`, `ChangeMessageVisibility`, `GetQueueAttributes`, all on the inbound queue only. Control has no SQS permission.
4. The processor reaches Control through the internal ALB (ingress from the processor security group) and SQS through the NAT gateway. No SQS VPC endpoint in `dev` (cost).
5. Secret container `csms-dev/idtag-pepper`; the value is set out of band.
6. CI builds and publishes three images; `scripts/deploy-dev.sh` and pause/resume cover three services.
7. This supersedes the "No SQS ... workers" part of ADR 0001 D11.

### K. RFID storage and authorization status (PR 2)

- **RFID storage (PR 2).** Store `HMAC-SHA256(pepper, idTag)` and a masked hint (`****1A2B`). The pepper comes from `IDTAG_PEPPER` (secret `csms-<env>/idtag-pepper`, at least 32 bytes). Raw tags are never logged or returned.
- **Authorization (PR 2).** `Accepted` or `Invalid` only. Unknown, blocked, and tags of a deactivated driver return `Invalid` (see F1).

## Alternatives considered

| Alternative | Why not chosen |
|---|---|
| Report every Heartbeat to Control | One database write per heartbeat per station; at 10,000 stations and a 300 s interval that is about 33 writes per second for no extra information beyond a 60 s resolution. |
| Store `online` as a column | Needs a sweeper to flip it when a gateway dies without reporting. Deriving it from `last_seen_at` is always correct for the chosen definition. |
| Row lock for connectivity | The update is a single statement whose `CASE` guards make it order-safe; a lock adds waiting on the hot boot path for no benefit. |

## Consequences

- Connectivity survives gateway restarts. A gateway that dies without reporting leaves `connected_connection_id` set; `online` still turns false after 2 × the heartbeat interval.
- `online` has a resolution of about 60 s plus the throttle window, which is adequate for operator display, not for routing.
- Follow-ups:
  - **F1. Blocked/Expired statuses.** Phase 2 returns `Invalid` for a blocked tag and for any tag of a deactivated driver. When `Blocked` (and `Expired`) statuses are introduced, these cases must return `Blocked` instead of `Invalid`. Code marker: `FOLLOW-UP(ADR-0006 F1)` in `decideAuthorization` and its tests.
  - **F2. DLQ monitoring.** Unknown-transaction events and conflicting payloads land in the inbound DLQ. Phase 6 (observability) must add DLQ depth and oldest-message-age alarms and a safe redrive procedure.

## Related

- [ADR 0001: Phase 0/1 decisions](0001-phase-0-1-decisions.md) (A2, A7)
- [ADR 0002: Locking strategy](0002-locking-strategy.md)
- [ADR 0003: Repository port](0003-repository-port.md)
- [Reliability](../RELIABILITY.md)
