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

### Later Phase 2 decisions (recorded here, implemented by later pull requests)

- **RFID storage (PR 2).** Store `HMAC-SHA256(pepper, idTag)` and a masked hint (`****1A2B`). The pepper comes from `IDTAG_PEPPER` (secret `csms-<env>/idtag-pepper`, at least 32 bytes). Raw tags are never logged or returned.
- **Authorization (PR 2).** `Accepted` or `Invalid` only. Unknown, blocked, and tags of a deactivated driver return `Invalid` (see F1).
- **Async pipeline (PR 4).** SQS inbound queue and DLQ, `apps/charging-event-processor`, inbox dedup in Control. An event for an unknown transaction is retryable (409) and lands in the DLQ after `maxReceiveCount`. The StopTransaction reply omits `idTagInfo`.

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
