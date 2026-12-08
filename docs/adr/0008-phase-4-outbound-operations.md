# ADR 0008: Phase 4 decisions (outbound operations)
## Status
Proposed
## Date
**Assumption:** the merge date of the pull request that sets this ADR to Accepted (planned in Phase 4 task 4.2).
## Deciders
Project owner. **Assumption:** the Phase 4 implementation plan is approved as written; the open points D5a and D5b below are still to be confirmed in pull request review.
## Context
[Architecture](../architecture.md) section 12 defines the Phase 4 gate: **the correct owner receives the job, a stale owner is fenced, and ambiguous outcomes are tracked safely.**
What is true before Phase 4:
- The gateway only answers station calls. It never sends a CALL (`apps/ocpp-gateway/src/server.ts`).
- Ownership of a station is tracked by `station.station.connected_connection_id` (migration `0002`) inside one Control instance. Nothing orders connections across gateway instances.
- `messaging.outbox_event` holds session events only. The outbox publisher does not exist yet.
- All services connect to PostgreSQL as the RDS master role `csms_admin`.
- `lockStation()` (ADR 0002) takes `SELECT ... FOR UPDATE` on the station row.
## Decision
### Requirements agreed with the owner
| ID | Decision |
|---|---|
| D1 | Commands: 1.6 `RemoteStartTransaction` / `RemoteStopTransaction`, 2.0.1 `RequestStartTransaction` / `RequestStopTransaction`. No `Reset`, no `ChangeAvailability`. Canonical names: `RemoteStart`, `RemoteStop`. |
| D2 | The fencing epoch is `station.station.connection_epoch` in PostgreSQL. Redis holds only a routing hint (lease and wakeups). |
| D3 | The outbox publisher claims `CommandRequested` rows only. Session rows stay unpublished. |
| D4 | The Coordinator reads the outbox directly as the narrow role `csms_coordinator`. Domain transitions still go through Control HTTP. |
| D5 | Unknown outcomes become `Indeterminate` and are resolved by matching charger observations. Remote start and stop are never resent. |
| D6 | Redis runs locally and in tests. Terraform for ElastiCache and the Coordinator is written and passes `terraform validate`, but is not applied. |
| D7 | Redis client: `ioredis`, Lua scripts registered with `defineCommand`. |
| D8 | Four stacked pull requests, one per layer (domain/DB/Control, gateway delivery, Coordinator, acceptance). |
### Open points (to confirm in review)
- **D5a Raw idTag for remote start.** **Assumption:** the operator request carries the raw `idTag`. Control checks it against an active enrolled tag and keeps the raw value in `operation.remote_command.dispatch_payload` until the command is claimed. The fenced claim reads the payload, sets it to `{}` in the same statement and returns the tag to the owning gateway once; the command is never resent, so Control needs it no more. Terminal transitions scrub as well (a `Queued` command that expires or never claims). `id_tag_hash` is stored for matching. The raw tag is never written to the outbox, SQS, Redis or logs. It is returned only to the owning gateway by the claim call.
- **D5b 2.0.1 `remoteStartId`.** **Assumption:** `TransactionEventStartedRequest` gains an optional `remoteStartId` (from `transactionInfo.remoteStartId`). This is an additive change to a Phase 3 DTO. Without it, matching falls back to `id_tag_hash` plus EVSE.
- **D4a Database roles.** Out of scope: all services still use `csms_admin`, so `csms_coordinator` is the first non-master role. The local `terraform.tfstate` holds the dev DB password in plain text (gitignored).
### Command state machine (`packages/domain/commands`)
States: `Queued`, `Dispatched`, `Acknowledged`, `Indeterminate`, and the terminal states `Completed`, `Rejected`, `Failed`, `Expired`. `Indeterminate` is visible to operators and can still move when evidence arrives.
| From | To | Trigger |
|---|---|---|
| Queued | Dispatched | claim with matching epoch and connection |
| Queued | Expired | TTL sweep |
| Dispatched | Acknowledged | outcome `Accepted` |
| Dispatched | Rejected | outcome `Rejected` |
| Dispatched | Failed | outcome `CallError` |
| Dispatched | Indeterminate | outcome `Timeout`, `ConnectionLost` or `InvalidResponse`; stale-dispatch sweep |
| Dispatched | Completed | matching observation before the outcome arrives |
| Acknowledged | Completed | matching session observed |
| Acknowledged | Failed | no matching session within the match window (sweep) |
| Indeterminate | Failed | `dispatched_at + matchWindow` has passed without evidence or a match (sweep) |
| Indeterminate | Acknowledged / Rejected | late outcome evidence |
| Indeterminate | Completed | matching observation in the window (before the sweep above fires) |
- **Reorder.** In 1.6, `StartTransaction` is synchronous to Control while the outcome travels through SQS, so `Dispatched → Completed` is the normal path. An `Accepted` outcome that arrives afterwards only records evidence on the attempt.
- **Window end is terminal.** Both `Acknowledged` and `Indeterminate` become `Failed` once `dispatched_at + matchWindow` has passed (`applyMatchWindowElapsed`; one sweep, counted in `failed`). Accepted trade-off: a matching `StartTransaction` that arrives after the window no longer completes the command (for example a driver who plugs in after more than 120 s), and the operator sees `Failed` next to a running session. Late evidence on a `Failed` command only records on the attempt. The alternative, keeping `Indeterminate` open, left the command and its evidence permanently ambiguous.
- **One send at most.** A command has at most one attempt that was sent. A claim followed by a gateway crash before the send becomes `Indeterminate` through the stale-dispatch sweep.
- **Second live start.** `POST .../remote-start` returns 409 `start_already_pending` (the message names the blocking command id) when a non-terminal `RemoteStart` (`Queued`, `Dispatched`, `Acknowledged`, `Indeterminate`; an expired but unswept `Queued` does not count) exists for the same station and tag hash. The lookup runs in the insert's transaction behind `pg_advisory_xact_lock(hashtextextended('remote-start:<station>:<tagHash>', 0))`, so two concurrent creates with different keys give one 201 and one 409. `lockStation()` is not used. A replay with the same `Idempotency-Key` still returns the existing command (200). There is no operator override yet.
- **Matching** runs in the same transaction as the observation. 2.0.1: by `remoteStartId`, otherwise by `id_tag_hash` plus EVSE. 1.6: by `id_tag_hash` plus connector (any connector when the command named none). Only observations in `[dispatched_at, dispatched_at + matchWindow]` count; the SQL prefilter bounds the scan with `dispatched_at >= observedAt - matchWindow` (served by the existing index on `(station_id, state, created_at)`), and the domain predicate decides. A remote stop completes when the target session ends, by `StopTransaction` or TransactionEvent `Ended`.
- **Defaults** (environment variables; copied into RELIABILITY): command TTL 120 s (operator range 30 to 900 s), CALL response timeout 30 s, match window 120 s, stale `Dispatched` threshold response timeout + 30 s, Redis lease TTL 90 s with renew every 30 s, outbox poll 1 s with batch 50, sweep interval 15 s.
### Data model (migrations `0008_commands.sql`, `0009_coordinator_role.sql`)
- `station.station.connection_epoch bigint NOT NULL DEFAULT 0`. A non-stale `connected` report increments it in the same UPDATE that sets `connected_connection_id`. The response is `{recorded, connectionEpoch}` or `{recorded, superseded: true}`.
- `operation.remote_command` and `operation.command_attempt` as in the plan; `command_attempt` is the operator audit trail.
- Index on `messaging.outbox_event (event_type, created_at, id) WHERE published_at IS NULL`.
- `csms_coordinator` is created `NOLOGIN` if missing, with `USAGE ON SCHEMA messaging`, `SELECT` and `UPDATE (published_at)` on `messaging.outbox_event`. The login password is set out of band.
### Fencing
`POST /internal/commands/:id/claim` runs one transaction: `SELECT connection_epoch, connected_connection_id ... FOR SHARE` on the station row (a new query; `lockStation()` is unchanged), reject with 409 `fenced` on mismatch, conditional `UPDATE ... WHERE state='Queued' AND expires_at > now()` (409 `not_claimable` when no row changes), insert the attempt, return the canonical command. An epoch bump waits for an in-flight claim and the reverse.
Residual window: a claim can succeed just before a reconnect bumps the epoch. The old gateway then sends on a socket that is half-open or closing, and the outcome is `Indeterminate`. This cannot be closed and is documented in RELIABILITY.
### Redis ownership
- Key `csms:lease:{stationId}`: hash `{gatewayInstanceId, connectionId, epoch}` with a PX TTL. Lua scripts: `register` (writes only when the stored epoch is missing or lower), `renew` (only when the connectionId matches), `release` (same condition).
- When `renew` finds a newer epoch, the old gateway closes its socket with 4000 (superseded). This is the cross-instance form of ADR 0001 D9.
- Wakeups use Pub/Sub on `csms:gw:{gatewayInstanceId}` with `{stationId, commandId}`. They are hints. After obtaining an epoch a gateway lists `GET /internal/stations/:id/commands?state=Queued` and claims in creation order, so a lost wakeup or a Redis outage delays a command but does not lose it. Inbound OCPP is unaffected by a Redis outage.
### Gateway and Coordinator
- The gateway keeps a `PendingCalls` map per connection. Response frames bypass the inbound serialization chain in `server.ts`. Outcomes (`Accepted`, `Rejected`, `CallError`, `Timeout`, `ConnectionLost`, `InvalidResponse`) are enqueued as a `CommandOutcome` envelope on the inbound queue with idempotency key `commandId:attemptId`.
- The Coordinator runs three loops: outbox publisher (as `csms_coordinator`, `FOR UPDATE SKIP LOCKED`, `SendMessageBatch`, duplicate publication is harmless), job consumer (wakeup and retry until the command leaves `Queued`; no lease means ack), and sweep (`POST /internal/commands/sweep` every 15 s; idempotent conditional updates, so several replicas are safe without advisory locks).
### Not changed
`lockStation()` (ADR 0002), the inbound queue configuration, inbound OCPP behaviour, and applying anything to dev.
## Alternatives considered
| Alternative | Why not chosen |
|---|---|
| Fencing epoch in Redis | Redis can lose data on failover; a lost counter would let a stale owner pass. PostgreSQL already orders connections. |
| Resend a command after a timeout | Remote start and stop are not idempotent on the charger; a resend could start a second session. |
| Coordinator writes domain state directly | Splits domain writes across two services (Control owns all DB writes). |
| Advisory lock for a single Coordinator | Conditional UPDATEs are already idempotent; a lock adds a failure mode. |
| Hash-only idTag for remote start | The CALL must carry the raw tag, and enrolled tags are stored only as an HMAC. |
## Consequences
- An operator can start and stop sessions on both protocol versions; ambiguous outcomes stay visible instead of being retried.
- The outbox publisher and `csms_coordinator` introduce a second DB role and a new always-on service.
- Update in the same pull requests: [RELIABILITY](../RELIABILITY.md) (claim lock, idempotency, timeouts, capacity; rule R1), [ENVIRONMENTS](../ENVIRONMENTS.md) (Redis and command-queue parity; rule E1), [TESTING](../TESTING.md), `AGENTS.md`, architecture section 12.
### Follow-ups (not part of this ADR)
- Reset and ChangeAvailability, Phase 6 incidents and reconciliation, per-service DB roles.
- **Clock skew in connectivity ordering (known limitation).** `applyConnectivity` decides whether a `connected` report is stale by comparing the gateway-reported `at` with `connectivity_changed_at`. A gateway clock behind another's by more than the failover time can get `superseded` for the newer connection. The claim still fences by connection id and epoch under a row lock, so two owners cannot both claim; skew can only select the wrong owner for a while. Not changed here; a later change can use the database clock or compare epochs.
- **`csms_coordinator` reads all outbox payloads (accepted for now).** Migration `0009` grants `SELECT` on the whole `messaging.outbox_event` table, so the role can read session event payloads although D3 limits it to `CommandRequested` rows. PostgreSQL has no per-row grant short of row-level security. Accepted because session payloads carry no raw idTag, the role has no write access beyond `UPDATE (published_at)`, and the Coordinator runs inside the same private network and trust boundary as Control. Revisit with per-service roles or row-level security.
## Related
- [ADR 0001: Phase 0/1 defaults and resolutions](0001-phase-0-1-decisions.md) (D9)
- [ADR 0002: Keep pessimistic row locking in `lockStation()`](0002-locking-strategy.md)
- [ADR 0006: Phase 2 decisions](0006-phase-2-authorized-session.md)
- [ADR 0007: Phase 3 decisions](0007-phase-3-ocpp-201.md)
- [Architecture](../architecture.md) section 12
