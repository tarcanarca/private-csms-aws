# ADR 0007: Phase 3 decisions (OCPP 2.0.1)

## Status

Accepted

## Date

2026-12-04

## Deciders

Project owner (Phase 3 implementation plan approved 2026-12-04).

## Context

[Architecture](../architecture.md) section 12 defines Phase 3 as OCPP 2.0.1 support: Boot, Authorize, TransactionEvent `Started` synchronous, `Updated`/`Ended`, and seqNo gaps. The acceptance gate is "ordered projection and incomplete-state detection; version-independent session read API".

What is true before Phase 3:

- The gateway negotiates only `ocpp1.6` (`apps/ocpp-gateway/src/server.ts`, `handleProtocols` and the pre-check in `onUpgrade`) and always builds an `Ocpp16Session`.
- Error codes, frames and schemas live in `packages/ocpp-1.6`. [ADR 0001](0001-phase-0-1-decisions.md) A4 requires a separate 2.0.1 table.
- Contracts, `session.charging_session` (migration `0004`) and the read API are shaped around 1.6. The transaction id is an integer that Control generates, there is one `connectorId`, no EVSE and no seqNo. `id_tag_hash`, `authorization_status` and `meter_start_wh` are NOT NULL.
- An async event for an unknown transaction returns 409 and dead-letters after `maxReceiveCount` ([ADR 0006](0006-phase-2-authorized-session.md) Q).

Phase 3 is delivered in six pull requests. Each section says which pull request implements it.

## Decision

### Requirements agreed with the owner

| # | Decision |
|---|---|
| R1 | One generalized session table. The read API changes in a breaking way: `transactionId` becomes a string, `ocppVersion` and `evseId` (null for 1.6) are added, and the list cursor becomes `(startedAt, id)`. |
| R2 | Every TransactionEvent is persisted and buffered, unique on (station, transactionId, seqNo). The projection applies only the contiguous seqNo prefix, under a per-transaction row lock. An event that arrives early is stored and gets 200 with outcome `buffered`. An `Ended` that arrives while an earlier seqNo is missing makes the session `Incomplete` and lists the missing seqNos. Filling the gap later makes it `Complete`. No time-based sweeper (Phase 6). |
| R3 | 2.0.1 scope: BootNotification, Heartbeat, Authorize, TransactionEvent (`Started` sync, `Updated`/`Ended` async), StatusNotification and MeterValues. Late authorization is skipped on purpose (F1). |
| R4 | IdToken types `ISO14443`, `ISO15693`, `Local` and `Central` use the existing tag table and hash (normalized, upper-cased), so one enrolled tag works on both protocols. Every other type returns `Invalid`. Tag enrolment allows up to 36 characters; the 1.6 schema still limits 1.6 tags to 20. |
| R5 | Six pull requests on branches `feat/phase3-<topic>`, one worktree each. No Terraform, environment-variable or secret changes. |
| R6 | 2.0.1 schemas are vendored from the `mobilityhouse/ocpp` `v201/schemas` mirror with SHA-256 per file in `SOURCES.md` and a TODO to diff against the OCA package. |
| R7 | `fast-check` is approved as a root devDependency for property tests of the projection. |
| R8 | No owner knowledge overrides T7 or R4; they are recorded as assumptions. |

### Design

- **T1 Subprotocol (PR 2).** The gateway accepts `ocpp1.6` and `ocpp2.0.1`. When a station offers both, the gateway picks the first supported one in the station's own order. `handleProtocols` and the `onUpgrade` pre-check use the same rule. Path handling, Basic auth and the forwarded-HTTPS check do not change.
- **T2 Package (PR 1).** `packages/ocpp-2.0.1` has its own `errors.ts`, `frame.ts`, `validation.ts`, adapters and vendored schemas. The frame parser duplicates the 1.6 one on purpose, because the error codes differ and refactoring `ocpp-1.6` is out of scope. Malformed frames get `FormatViolation`, an unknown message type id gets `MessageTypeNotSupported`, and CALLERROR descriptions are cut to 255 characters. Validation uses `ajv` with the draft-06 meta-schema and `strict:false` (the files carry `javaType`). `required` maps to `OccurrenceConstraintViolation`, `type` to `TypeConstraintViolation`, anything else to `PropertyConstraintViolation`.
- **T3 Session interface (PR 2).** The gateway defines `StationSession { handleMessage(raw): Promise<string | null> }`, implemented by `Ocpp16Session` and `Ocpp201Session`. `onConnection` receives the negotiated version; the socket-level fallback CALLERROR uses that version's codes. The Rejected-boot gate (ADR 0001 A3) applies to both versions.
- **T4 IdToken (PR 2).** `AuthorizeRequest` gains `ocppVersion` and an optional `idTokenType`; `IdTagSchema` max length becomes 36. Control returns `Invalid` without a lookup when the type is not in {ISO14443, ISO15693, Local, Central}; otherwise it hashes as today. The 2.0.1 Authorize response is `{ idTokenInfo: { status } }`. Certificate and ISO 15118 fields are ignored.
- **T5 Data model (PR 3, migration `0006`).** `session.charging_session` gains `ocpp_version text NOT NULL DEFAULT '1.6'`, `evse_id`, `evse_connector_id` and `external_transaction_id`. `transaction_id`, `connector_id`, `id_tag_hash`, `id_tag_hint`, `authorization_status` and `meter_start_wh` become nullable. A CHECK requires 1.6 rows to have `transaction_id` and `connector_id`, and 2.0.1 rows to have `external_transaction_id` and no `transaction_id`. A partial unique index covers `(station_id, external_transaction_id) WHERE ocpp_version = '2.0.1'`. The 1.6 insert path is unchanged, so the previous release keeps working during a rolling deploy. The FK `(station_id, connector_id)` is MATCH SIMPLE and is not checked for 2.0.1 rows.
- **T5b Connector status (PR 3).** 2.0.1 connector status goes to a new table `station.evse_connector` keyed by `(station_id, evse_id, connector_id)`. `station.connector` stays as it is. `ConnectorView` gains `ocppVersion` and `evseId` (null for 1.6); the status enum becomes the union of both versions' enums, which adds `Occupied`.
- **T6 Transaction stream (PR 4, migration `0007`).** `session.transaction_stream` (one row per station transaction: `base_seq_no`, `next_seq_no`, `ended_seq_no`, `session_id`) and `session.transaction_event` (one row per seqNo, primary key `(station_id, transaction_id, seq_no)`, payload, payload hash, `applied_at`). The raw idToken is never stored. Serialization: `INSERT … ON CONFLICT DO NOTHING` of the stream row, then `SELECT … FOR UPDATE`. This is the short pessimistic pattern of rule L1 applied per transaction; `lockStation()` does not change.
- **T7 seqNo base (PR 4).** `Started` sets `base_seq_no` to its own seqNo and `next_seq_no` to base + 1. This works whether a station counts per transaction from 0 or keeps a running counter. Events that arrive before `Started` are stored and answered `buffered`. An event with a seqNo below the base, or above the stored `Ended`, is stored, logged as an anomaly and never applied; the async path answers it `stale`. **Assumption:** this matches the OCPP 2.0.1 Part 2 definition of `seqNo`; to be checked against the spec text.
- **T8 Projection (PR 4).** `planProjection(stream, storedEvents)` in `packages/domain/sessions` is pure. It applies stored events from `next_seq_no` while they are contiguous. `Started` creates the session and writes `SessionStarted` to the outbox; `meter_start_wh` comes from a `Transaction.Begin` or energy-register reading, or null. `Updated` applies meter samples (existing fingerprint dedup) and stores `chargingState`. `Ended` completes the session: `stopped_at` is the event timestamp, `meter_stop_wh` the `Energy.Active.Import.Register` reading or null, `stop_reason` the `stoppedReason` or null, and writes `SessionEnded`.
- **T9 Idempotency and conflicts (PR 4, PR 5).** Same (station, transactionId, seqNo) with the same payload hash is a duplicate. On the sync `Started` path a duplicate returns the stored authorization status, which covers a lost reply after commit. Same key with a different hash is `ConflictingEventError` (422: dead-lettered on the async path, CALLERROR `InternalError` on the sync `Started` path). A second `Ended` with a different seqNo is also a conflict. The per-message inbox (ADR 0006 Q) stays in front.
- **T10 Completeness (PR 3 shape, PR 5 behaviour).** `Active` while no `Ended` is seen; `Incomplete` when an `Ended` is stored but an earlier seqNo is missing, with `missingSeqNos` (first 100) in the detail view; `Complete` when the projection applied `Ended`. `state` stays `Active` until `Ended` is applied. 1.6 sessions keep returning `Active` or `Complete`.
- **T11 Async events (PR 5).** New envelope event types `TransactionEvent` (`Updated`/`Ended` only), `EvseStatusNotification` and `EvseMeterValues`. Numeric 2.0.1 sampled values become the canonical string `value`, with `unitOfMeasure.multiplier` applied and the unit taken from `unitOfMeasure.unit`. Standalone 2.0.1 `MeterValues` returns `no_transaction` and stores nothing, as in 1.6. The outcome enum gains `buffered`. Raw idTokens never go on the queue.
- **T12 Timeout (PR 4).** Gateway setting `TRANSACTION_EVENT_TIMEOUT_MS`, default 5000 ms, no gateway retry. Terraform does not set it.

### Not changed

`lockStation()` (ADR 0002), the inbound queue configuration, Terraform, the processor's status mapping, and the 1.6 protocol behaviour apart from the read-API shape (R1) and the subprotocol preference (T1).

## Alternatives considered

| Alternative | Why not chosen |
|---|---|
| Separate 2.0.1 session tables plus a union read view | Two write paths; the read API would be version-independent only on the surface. |
| Keep the integer `transactionId` in the read API and add `externalTransactionId` | Non-breaking, but leaves two transaction id fields with version-dependent meaning. The read API has no external consumers yet. |
| Reject out-of-order TransactionEvents with 409 and rely on SQS retries | A missing seqNo would leave no record, so incomplete sessions could not be detected, and reordered events would end in the DLQ. |
| Make the IdToken type part of the hashed identity | A tag enrolled for 1.6 would need a second enrolment for 2.0.1. |
| Share one frame parser and error table across versions | ADR 0001 A4 forbids a shared enum; the duplication is about 60 lines. |
| Implement late authorization (`Updated` with `idToken`, sync `idTokenInfo`) now | Extra sync path in gateway and Control; deferred by the owner (F1). |

## Consequences

- 2.0.1 stations can connect, boot, authorize, run transactions and report status with the same station and tag data as 1.6.
- Operators read one session shape for both versions; clients of the Phase 2 read API must treat `transactionId` as a string and use the new cursor.
- Out-of-order 2.0.1 events no longer dead-letter; a gap that never fills leaves the session `Incomplete` until Phase 6 reconciliation.
- Update in the same pull requests: [RELIABILITY](../RELIABILITY.md) (timeouts, ordering, buffering; rule R1), [TESTING](../TESTING.md), `AGENTS.md`, `README.md`.

### Follow-ups (not part of this ADR)

- **F1 Late authorization: skipped on purpose, still to be decided.** A TransactionEvent `Updated` or `Ended` that carries an `idToken` (for example a transaction started on cable plug-in and authorized later) is processed asynchronously. It is answered without `idTokenInfo`, and the token is never authorized or stored. Architecture section 5 says such an `Updated` should be synchronous; implementing that needs a sync path for `Updated` and an owner decision on the policy for a token that turns out `Invalid` mid-transaction. Marked `FOLLOW-UP(ADR-0007 F1)` in the gateway code and in RELIABILITY.
- **F2** Grace period and sweeper for open seqNo gaps (Phase 6 reconciliation).
- **F3** Event streams that never receive a `Started` are visible only in the database (`session.transaction_stream` without `session_id`).
- **F4** Mapping 1.6 connectors onto EVSEs.
- **F5** Other 2.0.1 actions (`NotifyEvent`, `SecurityEventNotification`, `NotifyReport`, …) answer `NotSupported` or `NotImplemented`.

## Related

- [ADR 0001: Phase 0/1 defaults and resolutions](0001-phase-0-1-decisions.md) (A3, A4, D8)
- [ADR 0002: Keep pessimistic row locking in `lockStation()`](0002-locking-strategy.md)
- [ADR 0006: Phase 2 decisions](0006-phase-2-authorized-session.md)
- [Architecture](../architecture.md) sections 5, 7 and 12
