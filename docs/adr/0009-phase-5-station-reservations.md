# ADR 0009: Phase 5 decisions (station-level reservations)
## Status
Proposed
## Date
**Assumption:** the owner approved the scope in the Phase 5 planning session on 2026-12-08. The status moves to Accepted when the owner confirms this ADR in pull request review and the open protocol items below are verified.
## Deciders
Project owner. **Assumption:** the decisions D1 to D16 were approved as written in the Phase 5 plan; the owner confirms them in review of the pull request that adds this ADR.
## Context
[Architecture](../architecture.md) section 12 defines Phase 5 as "Reservations & offline RFID" with the gate "pending offline reservation reconciles correctly; offline token use and stale-revocation risk explicit". Section 7 says to reserve a specific connector or EVSE. Both are replaced by this ADR (see D1 and D2).

What is true before Phase 5, checked in the repository:
- There is no reservation module, table, API or outbound `ReserveNow`. The only reservation data is the integer `reservationId` that a charger reports in `StartTransaction` or `TransactionEvent Started`, stored in `session.charging_session.reservation_id` (`packages/persistence/src/session-repository.ts`, `transaction-event-service.ts`).
- Drivers and tags exist (`access.driver`, `access.id_tag`, migration `0003`). Tags are stored only as an HMAC and a masked hint. `findTagForAuthorization` returns only `blocked` and `driverActive`, so authorization discards the driver identity (`packages/persistence/src/access-repository.ts`).
- Authorization responses carry only a status. The OCPP 1.6 `idTagInfo.parentIdTag` and the 2.0.1 `idTokenInfo.groupIdToken` fields exist in the vendored schemas but the adapters drop them (`packages/ocpp-1.6/src/authorize.ts`, `packages/ocpp-2.0.1/src/authorize.ts`).
- Connector status is observed, not provisioned: `station.connector` (1.6) and `station.evse_connector` (2.0.1) rows appear lazily from `StatusNotification` and session starts (`packages/persistence/src/inbound-repository.ts`, migrations `0004`, `0006`). Absence of a row means "not observed".
- Phase 4 gives fenced outbound delivery (epoch in PostgreSQL, Redis routing hint), the outbox, the Coordinator and the command-work queue ([ADR 0008](0008-phase-4-outbound-operations.md)). Its command types are `RemoteStart` and `RemoteStop` only (`CommandTypeSchema`, migration `0008`), and a claimed command is never resent.
- `lockStation()` takes `SELECT ... FOR UPDATE` on the station row and must not change without an ADR (rule L1, [ADR 0002](0002-locking-strategy.md)).
- The 2.0.1 session start locks the transaction stream first (`ingestTransactionEvent` in `apps/charging-control/src/transaction-event-service.ts`).

**Not verified** (the signed OCA specification is not available to this repository, and public sources did not confirm them): see "Open protocol verification" below. Nothing that depends on them may be dispatched until they are verified.
## Decision
### Scope
**D1. Scope.** Phase 5 delivers immediate, station-level reservations with `ReserveNow` and `CancelReservation` for OCPP 1.6J and 2.0.1, an operator API, offline creation, capability discovery, driver-group authorization and reservation consumption by sessions.

Deferred, on purpose, and to be written into [architecture](../architecture.md) as such:
- **Offline RFID authorization lists** (`SendLocalList`, list versions, stale-revocation tracking). The original Phase 5 gate for offline tokens is not met by this phase.
- **Driver-facing authentication and self-service.** Phase 5 exposes an operator API only. When the same endpoints become a Driver API, the driver ID is derived from the authenticated API subject, and a caller can no longer choose another driver's ID.
- Future-dated reservations and slot planning, connector- or EVSE-specific reservations, reservation inference without driver evidence, individual operator identity (the operator API still uses one shared bearer token), and any new deployable or AWS resource.

**D2. Station-level reservation.** A reservation holds one slot of a station. The CSMS never chooses the connector or EVSE; the charger assigns it when the driver arrives. OCPP 1.6J sends connector `0`. OCPP 2.0.1 omits `evseId`.

**D3. Capacity.** `remaining = usable discovered slots - slots occupied by active sessions - conflict-active reservations`, never below zero (`packages/domain/reservations/src/capacity.ts`).
- A slot is a 1.6 connector greater than zero, or a 2.0.1 EVSE greater than zero (several connectors of one EVSE are one slot). Connector 0 and EVSE 0 are the station as a whole and never count.
- Only an explicit `Unavailable` or `Faulted` makes a slot unusable (for an EVSE: every connector on it). An unknown or missing status does not.
- A session on an unusable or undiscovered slot is not subtracted a second time.
- A reservation that is not conflict-active (rejected, consumed, released, expired) does not count.
- Inventory is whatever was observed; there is no provisioned inventory in this phase. An empty inventory refuses admission as `no_inventory`.

### Identity
**D4. Operator request.** `POST /api/v1/stations/:stationId/reservations` takes `driverId` and an absolute `expiresAt` and requires `Idempotency-Key`. The driver must exist and be active. No RFID is chosen at creation; any active, unblocked tag of the driver can use the reservation. A driver has at most one conflict-active reservation, at any station.

**D5. Driver group token.** The token sent to the charger is the **last** 20 hexadecimal characters of the driver UUID, uppercase. (Amended in the Task 2 pull request from "first": the first characters of a time-ordered UUID are a timestamp, and the seeded demo drivers differ only in their last characters, so a first-20 token would collide.) It is a generated column of `access.driver`, so existing drivers are backfilled and the previous release can keep inserting drivers. It is stored on `access.driver` with a unique constraint, backfilled for existing drivers, and never rotated.
- It fits the 1.6 `idTag` and `parentIdTag` limit of 20 characters and the 2.0.1 limit of 36.
- **Accepted trade-off (owner choice):** it is a stable derivative of the internal driver identifier, not a random value. It is treated as pseudonymous data: sent to the charger, kept out of ordinary logs, outbox bodies, queue messages and Redis. It is returned to a gateway only in the fenced claim response and in an authorization response for an enrolled tag.
- A unique violation on insert is retried with a new driver UUID (about 74 random bits, so a collision is not expected).

**D6. Authorization.** Normal authorization is unchanged: an enrolled, unblocked tag of an active driver is accepted with or without a reservation. When the driver has a consumable reservation at the station, the response also carries the driver group token (`parentIdTag` in 1.6, `groupIdToken` in 2.0.1, also in the 1.6 `StartTransaction` and 2.0.1 `TransactionEvent` responses). An unknown, blocked or inactive tag never receives a token.

**D7. Authorization evidence.** A successful OCPP 2.0.1 `Authorize` is stored (station, connection, OCPP message id, driver, group token, time, expiry) before the response, idempotent on station, connection and message id. 1.6 stores nothing, because `StartTransaction` always carries the idTag (clarified in the Task 2 pull request). If the row cannot be stored the call fails (fail closed). It is valid for a configurable window (default 5 minutes), invalid after the connection closes, and consumed at most once. No raw RFID is stored. Old rows are not deleted yet; a retention sweep is a follow-up.

### Protocol and capability
**D8. Mapping (to be verified, see below).**
- 1.6 `ReserveNow`: `connectorId` 0, `idTag` and `parentIdTag` both set to the driver group token (so the charger can match on either), `expiryDate`, integer `reservationId`.
- 2.0.1 `ReserveNow`: no `evseId`, `idToken` and `groupIdToken` both `{ idToken: <token>, type: 'Central' }`, `expiryDateTime`, integer `id`.
- `CancelReservation`: the integer reservation id.
- The integer wire reservation id is unique per station, allocated once and kept across attempts. It is separate from the internal reservation UUID, and `session.charging_session.reservation_id` keeps meaning "the integer the charger reported".

**D9. Capability.** Reservation support is discovered after every accepted `BootNotification`, once the reply was written, and never changes the boot answer.
- 1.6: `GetConfiguration` for `SupportedFeatureProfiles` (must contain `Reservation`) and `ReserveConnectorZeroSupported` (must be true).
- 2.0.1: `GetVariables` (`Actual`) for `ReservationCtrlr.Available` and `ReservationCtrlr.Enabled`, plus the variable that allows reservations not tied to an EVSE (open item).
- A failed probe (timeout, CALLERROR, malformed or missing value, disconnect) leaves capability unknown. A later failure does not erase the last successful observation. Stale responses from an older connection never overwrite newer evidence.
- Implemented in task 3: the gateway probes after the reply (`apps/ocpp-gateway/src/capability-probe.ts`), Control keeps the evidence and the current state (`station.capability_probe_event`, `station.reservation_capability`), and operators read `GET /api/v1/stations/:id/reservation-capacity`, a dedicated view with the capability and the slot capacity, not part of `StationView`. Until reservations exist (task 4), `reserved` in that view is zero.
- Capability `Unknown` refuses creation. `Unsupported`, or `Supported` with `Enabled` false, refuses it as `not_supported`.

**D10. Offline creation.** A reservation can be created while the station is offline, using the last known capability and capacity, whatever their age. The response says so (`availabilityBasis: last_known` and the observation time); a `Pending` reservation is not a guarantee of a free charger. On reconnect the gateway refreshes capability first and dispatches only if the feature is still supported and enabled. If it is now unsupported or disabled, the reservation becomes `Rejected` with a safe reason. If the probe fails ambiguously, it stays `Pending` until the next reconnect or expiry.

Implementation (task 5): the gate is in the fenced claim of a `ReserveNow`, under the claim's station lock. It requires a successful probe observed on the connection that claims (`station.reservation_capability.observed_connection_id`). Without one it answers 409 `capability_pending` and changes nothing. With an `Unsupported` verdict, or `Supported` with `enabled` false, it moves the reservation to `Rejected` with last charger status `NotSupported` (a fixed word that is not a charger answer, migration `0013`) and the command to `Failed`, with no CALL. After a probe that observed something, the gateway lists the station's queued work again, so work created while the station was away goes out right after the probe. "Online" for the `live` or `last_known` basis means Control has a current connection for the station (read under the station lock) and its last sign of life is within twice the heartbeat interval. A recorded disconnect gives `last_known` however recent it was.

### State and delivery
**D11. State model** (`packages/domain/reservations/src/state.ts`). Two dimensions: `lifecycle` (`Active`, `Consumed`, `Cancelled`, `Expired`) and charger `enforcement` (`Pending`, `Confirmed`, `Rejected`, `Unknown`, `CancelPending`, `Cancelled`). `Confirmed` only after the charger accepted `ReserveNow`, or after a session echoed the wire reservation id.

A reservation is conflict-active, and so uses a slot and counts for its driver, while the charger may still hold it: `Active` with `Pending`, `Confirmed` or `Unknown`; `Cancelled` with `CancelPending`, `Unknown` or `Confirmed` (cancellation refused or unresolved). It stops when `ReserveNow` is refused, when it is consumed, when `CancelReservation` is accepted, and at the original expiry, which is the physical release boundary.

| Event | Lifecycle | Enforcement |
|---|---|---|
| Created | Active | Pending |
| `ReserveNow` Accepted | Active | Confirmed |
| `ReserveNow` Faulted, Occupied, Rejected, Unavailable, or CALLERROR | Active | Rejected |
| `ReserveNow` ambiguous (timeout, connection lost, invalid response) | Active | Unknown |
| Late answer on Unknown | Active | Confirmed or Rejected |
| Matching session | Consumed | Confirmed, or Cancelled when it was never dispatched |
| Cancel before any claim | Cancelled | Cancelled |
| Cancel when the charger may hold it | Cancelled | CancelPending, with one `CancelReservation` |
| `CancelReservation` Accepted | Cancelled | Cancelled |
| `CancelReservation` refused or CALLERROR | Cancelled | Confirmed (treated as still held) |
| `CancelReservation` ambiguous | Cancelled | Unknown |
| Original expiry | Expired (or stays Cancelled) | Cancelled (Rejected stays Rejected) |

"Confirmed" after a refused cancellation means "the charger refused to release it, so it is treated as held", not a new acceptance. This is the conservative reading: the slot stays used until expiry.

**D12. At most one send.** `ReserveNow` and `CancelReservation` are carried by the Phase 4 machinery (new command types linked to the reservation, fenced claim, outcome envelope, attempt rows). Once an operation was claimed it is never resent. A timeout, lost connection or invalid response leaves `Unknown`. What is retried is only work that was never claimed: after a reconnect the gateway lists the station's queued reservation work, as it does for remote commands. Duplicate outbox, queue or outcome delivery is harmless because the claim is conditional. Operations reach new consumers before an operator can produce them (D15). Reservation operations carry no raw RFID, so the claim response holds only the driver group token.

Implemented in task 4 (`operation.reservation`, migration `0012`; `ReserveNow` and `CancelReservation` as command types linked to their reservation): a command that carries a reservation ends on the charger's answer (`Accepted` is `Completed`) and the match-window sweep skips it; the claim refuses a `ReserveNow` for a reservation that is not `Active` and `Pending`, and a `CancelReservation` for one that is not `Cancelled` or `Expired`; the outcome settles the reservation in the same transaction, once per attempt; the stale-dispatch sweep moves an unanswered, claimed `ReserveNow` and its reservation to `Indeterminate` and `Unknown`. The reservation's wire id comes from one sequence, so it is unique per station and across stations. The nullable session columns (`driver_id`, `csms_reservation_id`) are added with the task that uses them (task 7), and the feature flag for creation arrived with the operator route (task 5).

Implemented in task 5: the operator API (`POST /api/v1/stations/:stationId/reservations`, `GET /api/v1/reservations/:id`, `GET /api/v1/reservations`) for OCPP 1.6 stations (2.0.1 followed in task 6, below). Creation writes the reservation, its `ReserveNow` command and the outbox row in one transaction under the driver and station locks (D14). `parentIdTag` is returned in the 1.6 `Authorize` and `StartTransaction` answers (D6). The capacity view now counts conflict-active reservations. Migration `0013` adds the `NotSupported` charger status word. Not built yet: consumption of a reservation by a session (task 7), so until then a started session does not release its reservation, cancellation and expiry sweeps (task 8), and 2.0.1 parity (task 6).

Implemented in task 6 (OCPP 2.0.1 parity): creation is open to 2.0.1 stations, with the slot count by EVSE (D3). The 2.0.1 `Authorize` answer and the `TransactionEvent Started` answer carry `idTokenInfo.groupIdToken` (type `Central`, the driver group token) under the same rule as 1.6 (D6). The `ReserveNow` adapter, built in task 4, sends no `evseId`. Because the variable `NonEvseSpecific` is unverified (open item 1), a 2.0.1 station that does not answer it stays `Unknown` and cannot be reserved: parity is built and tested against a simulated charger, and it is effectively closed for real stations until that item is verified. A 2.0.1 `Started` without an idToken still gets no token.

Implemented in tasks 7 to 9 (one pull request):
- **Consumption (D13, D14):** sessions gain nullable `driver_id` and `csms_reservation_id` (migration `0014`, unique on the reservation). Both start paths take the station row lock first; the 2.0.1 start therefore now locks the station before its transaction stream, as D14 required. Matching follows D13 exactly; authorization evidence that identified the driver is consumed even when no reservation matched, so one `Authorize` serves one start. A reservation that never reached the charger is closed (`Consumed` and `Cancelled`) with its unsent `ReserveNow` `Failed`. The answer of the start that consumed a reservation keeps the group token; a resend after that does not get it (documented limit). The session view shows `reservationId`.
- **Cancellation (D11, D12):** `POST /api/v1/reservations/:id/cancel`, under the station lock, with the outcomes of the D11 table. It is allowed while creation is switched off.
- **Expiry (D11):** the Coordinator's existing sweep call closes reservations past their expiry; no new loop, queue or setting.
- **Acceptance (task 9):** `tests/integration/phase5-acceptance.test.ts` tells the Phase 5 gate as one story per protocol.

Phase 5 is complete by design with this. The status stays Proposed until the owner accepts it, and real-station use stays blocked on the open protocol verification items 1 to 5.

**D13. Consumption.** In the transaction that creates the session, after the station lock:
1. Resolve the driver: the driver of the RFID in the start message, else the single live authorization evidence on the same connection (2.0.1 `Started` without an `idToken`). Several live candidates, even of one driver, resolve nothing.
2. If the station sent a wire reservation id, match that reservation and require the same driver. An unknown id, a different driver, or no driver evidence consumes nothing.
3. Else, if the driver has exactly one consumable reservation at the station, consume it. Two or more consume nothing.
4. Consume the reservation and the evidence in that transaction. A failed match never rejects a valid session; it records privacy-safe anomaly evidence. A duplicate start returns the stored result and consumes nothing again.
Sessions gain nullable `driver_id` and `csms_reservation_id`.

**D14. Lock order.** One order everywhere: the station row (`SELECT ... FOR UPDATE`, rule L1), then reservation rows, then the transaction stream and session rows. Reservation changes, session starts and capacity decisions that depend on them take the station lock first. The reservation transaction port takes the lock itself (`lockStationForReservations`) and does not change `lockStation()` ([ADR 0002](0002-locking-strategy.md)). Creation also takes a transaction-scoped advisory lock on the driver (`lockDriverForReservations`) **before** the station lock, because the one-reservation-per-driver rule spans stations and no station lock covers it. Only creation takes it, so it adds no edge to the station, reservation, session order. The 2.0.1 start currently locks the stream first; the task that wires consumption changes that order and tests it. Low-contention reservation updates use optimistic row versions (rule L2).

**D15. Rollout.** Migrations are forward-only and additive (next number `0010`): driver group token, reservation table, authorization evidence, capability tables, nullable session columns, and widened command types and constraints. Because old consumers have closed enums (the previous Coordinator treats an unknown command type as poison), new code that understands the operations is deployed everywhere before reservation creation is enabled, behind a feature flag that is off by default (`RESERVATIONS_ENABLED`, read by Control; reading reservations is always available).

**D16. Timings** are deployment assumptions read from the environment with these defaults: expiry from 300 s to 86,400 s (`RESERVATION_EXPIRY_MIN_SECONDS`, `RESERVATION_EXPIRY_MAX_SECONDS`), authorization evidence window 300 s (`AUTHORIZATION_EVIDENCE_WINDOW_MS`). They are not product rules.

### Open protocol verification (blocking before dispatch)
These cannot be settled from the schemas alone. Until each is verified against the signed OCA specification, or a test charger, the affected capability stays `Unknown` and nothing is dispatched.
1. **2.0.1 variable for reservations without an EVSE.** The expected name is `ReservationCtrlr.NonEvseSpecific`. It could not be confirmed from public sources.
2. **2.0.1 group matching.** Whether the charger matches the presented token's `groupIdToken` from the `Authorize` response against `ReserveNow.groupIdToken`, and what `ReserveNow.idToken` must hold. D8 sets both to the token to cover either reading.
3. **1.6 group matching.** Whether the charger matches the `parentIdTag` of the `Authorize` response against the reservation's `parentIdTag`. D8 sets `idTag` and `parentIdTag` both to the token.
4. **1.6 `ReserveConnectorZeroSupported`** as the capability for connector `0` reservations.
5. A real charger (or the vendor documentation) for each model that will be deployed. Behaviour with connector `0` and without `evseId` is optional in both specifications and vendor-dependent.
## Alternatives considered
| Alternative | Why not chosen |
|---|---|
| Reserve a specific connector or EVSE (the original design) | The owner wants a station-level slot. The CSMS cannot know which connector the driver will use, and observed status is stale. |
| Reserve by raw RFID in the API | Needs the raw tag after creation, which is stored only as an HMAC, so it would keep a transient raw tag in the command payload. The driver ID needs none. |
| Random or HMAC driver token | More private. The owner chose the UUID derivative for simplicity; the trade-off is accepted in D5. |
| Provisioned inventory or configured slot count | More accurate, but a new operator workflow. Observed inventory with active-session and reservation accounting is enough for this phase and is visible as `last_known`. |
| Resend an ambiguous `ReserveNow` | Not proven idempotent on chargers, and the Phase 4 rule is to never resend. An unknown outcome is shown and resolved by evidence or expiry. |
| Reject creation while the station is offline | Simpler, but drops the offline-pending behaviour the architecture describes. |
| Infer a reservation from the station's only reservation without driver evidence | Could assign another driver's session. |
| Use the most recent authorization when several exist | Guessing. No inference is safer than a wrong one. |
## Consequences
- An operator can reserve a slot for a driver, offline or online, and see whether a charger confirmed it. A driver with an enrolled RFID is recognised as the reservation holder without a per-reservation RFID.
- Offline RFID authorization lists are not built. The Phase 5 row of the architecture table and its gate are rewritten to say so.
- Tokenless 2.0.1 starts can consume a reservation only through a unique prior `Authorize` on the same connection.
- The group token is a stable derivative of the driver UUID. Anyone who sees it can link sessions of one driver at the charger operator.
- A reservation can outlive its use: an ambiguous cancellation holds a slot until the original expiry.
- Reservation capacity is only as good as the observed status. An overbooked station is reported, not prevented, after a status change.
- Update in the same pull requests: [RELIABILITY](../RELIABILITY.md) (slot admission, one-send, evidence window, lock order; rule R1), [ENVIRONMENTS](../ENVIRONMENTS.md) (new settings; rule E1), [TESTING](../TESTING.md), `AGENTS.md`, [architecture](../architecture.md) sections 3, 7 and 12.
### Follow-ups (not part of this ADR)
- Offline RFID authorization lists; Driver API authentication and self-service; provisioned slot inventory; future-dated reservations; per-operator identity; `Reset` and `ChangeAvailability`.
## Related
- [ADR 0002: Keep pessimistic row locking in `lockStation()`](0002-locking-strategy.md)
- [ADR 0003: Repository port](0003-repository-port.md)
- [ADR 0006: Phase 2 decisions](0006-phase-2-authorized-session.md)
- [ADR 0007: Phase 3 decisions](0007-phase-3-ocpp-201.md)
- [ADR 0008: Phase 4 decisions](0008-phase-4-outbound-operations.md)
- [Architecture](../architecture.md) sections 7 and 12
