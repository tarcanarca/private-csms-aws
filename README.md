# private-csms-aws

Private-network CPO charging station management system (OCPP 1.6J / 2.0.1) on AWS. Architecture baseline:
[`docs/architecture.md`](docs/architecture.md). Decisions: [`docs/adr/`](docs/adr/).

## Documentation

| Path | Purpose |
| --- | --- |
| [`docs/architecture.md`](docs/architecture.md) | Architecture baseline: components, boundaries and data flow. |
| [`docs/ENVIRONMENTS.md`](docs/ENVIRONMENTS.md) | Environments and how they are configured. |
| [`docs/DELIVERY.md`](docs/DELIVERY.md) | Build, CI and delivery process. |
| [`docs/RELIABILITY.md`](docs/RELIABILITY.md) | Reliability expectations and failure-handling behavior. |
| [`docs/TESTING.md`](docs/TESTING.md) | Test strategy, test layers and how to run them. |
| [`docs/adr/`](docs/adr/README.md) | Architecture decision records (index in `docs/adr/README.md`). |
| [`AGENTS.md`](AGENTS.md) | Instructions and conventions for AI coding agents working in this repository. |

## Status

Phase 0 (foundations), the Phase 1 slice and Phase 2 (authorized session, OCPP 1.6J) are implemented:
`BootNotification` (sync, persisted), `Heartbeat` (gateway-local), `Authorize` and `StartTransaction` (sync, Control),
and `StatusNotification`, `MeterValues` and `StopTransaction` (async: gateway enqueues to SQS before acknowledging,
the Event Processor applies them through Control with inbox deduplication). Drivers, RFID tags, sessions and
connectors are exposed through the operator API.

Phase 3 (OCPP 2.0.1) is implemented next to 1.6J: the gateway negotiates `ocpp1.6` or `ocpp2.0.1` (first supported
in the station's order); `BootNotification`, `Heartbeat` and `Authorize`; `TransactionEvent` `Started` is synchronous,
`Updated`/`Ended`, `StatusNotification` and `MeterValues` go through SQS. Every TransactionEvent is stored and applied in
seqNo order; an `Ended` behind a missing seqNo leaves the session `Incomplete` until the gap fills. The session read API
has one shape for both versions. Late authorization (an `Updated` carrying an `idToken`) is deliberately not built
(ADR 0007 F1).
Phase 4 (outbound operations) is implemented: an operator can send `RemoteStart` and `RemoteStop` (1.6J
`RemoteStartTransaction`/`RemoteStopTransaction`, 2.0.1 `RequestStartTransaction`/`RequestStopTransaction`). The
fencing epoch lives in PostgreSQL, Redis holds only a lease and wakeup routing hint, the Command & Reconciliation
Coordinator publishes the outbox to the command-work queue, and an unknown outcome becomes `Indeterminate` and is
resolved by matching charger observations. `Reset` and `ChangeAvailability` are not built, and commands are never
resent. ADR 0008 is **Accepted**. Phases 2, 3 and 4 are **deployed to
dev**, including Redis (ElastiCache) and the Coordinator (Terraform applied 2026-12-08).
Phase 5 (station-level reservations) is **in progress**: ADR 0009 is Proposed. The pure domain rules exist
(`packages/domain/reservations`), every driver has a group token, a successful OCPP 2.0.1 Authorize is stored as
evidence, and the gateway probes each accepted station for reservation support (operators read it with the slot capacity), and ReserveNow and CancelReservation can be stored and delivered to a station by the Phase 4 pipeline. An operator can reserve a station for a driver on OCPP 1.6 and 2.0.1 stations, also while the station is offline
(`POST /api/v1/stations/:stationId/reservations`, off unless `RESERVATIONS_ENABLED=true`): the `ReserveNow` goes out after a
capability probe on the current connection and the driver's RFID gets the group token as `parentIdTag` (1.6) or
`groupIdToken` (2.0.1). A 2.0.1 station cannot be reserved until it answers the unverified variable
`ReservationCtrlr.NonEvseSpecific`. A started session consumes the driver's reservation, operators can cancel
(`POST /api/v1/reservations/:id/cancel`), and the Coordinator's sweep closes expired reservations. Phase 5 is built; ADR 0009
stays Proposed and real-station use waits for its open protocol items. Offline RFID authorization lists and
Driver API authentication are deferred.
Phase 6 (operations) is **built, with the AWS side not applied**: ADR 0010 is Proposed. The services emit OpenTelemetry traces and metrics (off unless
`TELEMETRY_ENABLED=true`; `npm run local:up` turns it on and starts a local collector), the Coordinator reports the P0 gauges
from `GET /internal/operations/summary`, and Control detects operational incidents (offline stations, faults, stale or
incomplete sessions, indeterminate commands, unknown reservations, conflicting duplicates) that operators list, acknowledge and
resolve at `/api/v1/incidents`. Reconciliation only detects: it never closes or changes a session. The Terraform for the
collector sidecar, the alarms, the SNS topic and the dashboard exists and has been planned against dev, but not applied; the
story is `tests/integration/phase6-acceptance.test.ts` and the DLQ procedure is `docs/RUNBOOK-DLQ.md`. Phases 7 and later are **not built yet**. See ADR 0001, ADR 0006, ADR 0007, ADR 0008, ADR 0009
and ADR 0010; conventions and catalogue: `docs/OBSERVABILITY.md`.

## Layout

```
apps/ocpp-gateway        WebSocket / OCPP-J adapter (protocol only; no business rules)
apps/charging-control    Fastify HTTP API; domain modules; owns all DB writes
apps/charging-event-processor  SQS consumer: inbound queue -> Control /internal/ocpp/events
apps/comm-recon-coordinator  Outbox publisher, command-work job consumer, sweep (ADR 0008)
packages/contracts       Version-independent DTOs and event envelopes (zod)
packages/ocpp-1.6        Frames, error codes, OCA JSON schemas, 1.6 <-> canonical adapters
packages/ocpp-2.0.1      2.0.1 frames, error codes, OCA JSON schemas, 2.0.1 <-> canonical adapters
packages/domain/stations Pure station rules and repository port (no I/O)
packages/domain/access   Drivers, RFID tags, authorization decision, repository port
packages/domain/reservations Reservation state, slot capacity, admission, session matching, repository port (ADR 0009)
packages/domain/sessions Charging sessions, stop/meter/status rules, repository ports
packages/messaging       SQS publisher port and long-polling consumer (AWS SDK v3)
packages/persistence     pg pool, transactions, migrator, SQL migrations, repositories
packages/observability   Structured logger with redaction
tests/                   protocol (contract), integration, reliability (failure paths), support (charger harness)
infrastructure/terraform dev environment (network, 2 ALBs, ECS, RDS, ElastiCache, SQS); applied to dev
```

## Run it

Tests:

```bash
npm ci
npm run db:up                  # PostgreSQL 16 on localhost:5433 and ElasticMQ (SQS) on localhost:9324
npm run typecheck && npm run lint
npm test                       # unit + protocol + parity + integration + failure-path (needs db:up)
npm run test:unit              # no containers needed
```

Local environment (all four services against local PostgreSQL and ElasticMQ):

```bash
npm run local:up                     # npm ci, build, containers, migrations, seed, start control, gateway, processor, coordinator
npm run local:up -- --skip-install   # same without npm ci (faster refresh after a code change)
npm run local:up -- --fresh          # also recreate the containers: empty database and queues
npm run local:status                 # services, containers, inbound queue and DLQ depth
npm run local:logs                   # follow all logs (or: npm run local:logs -- processor)
npm run local:stop -- processor      # stop one service; npm run local:start -- processor starts it again
npm run local:down                   # stop the services (add -- --containers to stop the containers too)
```

`local:up` can be re-run at any time: it stops running services first, migrations are forward-only and the seed is idempotent. Settings are in `scripts/local.env` (local-only values, not secrets); variables already exported in your shell take precedence, for example `POSTGRES_HOST_PORT=5435 npm run local:up` when another checkout holds the default ports. Logs and pid files go to `.local/`. ElasticMQ creates `csms-local-inbound` and `csms-local-inbound-dlq` with the production redrive policy, visibility and receive wait (`infrastructure/local/elasticmq.conf`, rule E1).

```bash
curl -s -XPOST localhost:8080/api/v1/stations -H 'authorization: Bearer local-operator-token' \
  -H 'content-type: application/json' -d '{"stationId":"CP001"}'    # returns the one-time password
# connect a charger to ws://localhost:9001/ocpp/CP001 with subprotocol ocpp1.6 or ocpp2.0.1 and Basic auth CP001:<password>
```

### Demo data
`npm run local:up` seeds the demo data. To seed by hand, `npm run db:seed` (after `npm run migrate`, with `DATABASE_URL` and `IDTAG_PEPPER` set) creates six demo stations. It is idempotent: a re-run resets each demo station's status and credential and leaves boot-derived data (vendor, boot count) alone.

| Station | Status | Password |
|---|---|---|
| `DEMO-001`, `DEMO-002`, `DEMO-003` | Accepted | `demo-<stationId>` |
| `DEMO-PENDING` | Pending | `demo-DEMO-PENDING` |
| `DEMO-REJECTED` | Rejected | `demo-DEMO-REJECTED` |
| `DEMO-NOCRED` | Accepted, no credential (cannot authenticate) | none |

It also creates three demo drivers, one RFID tag each:

| idTag | Authorize result |
|---|---|
| `DEMOTAG001` | Accepted |
| `DEMOTAG002` | Invalid (tag blocked) |
| `DEMOTAG003` | Invalid (driver deactivated) |

Tags are stored only as `HMAC-SHA256(IDTAG_PEPPER, upper(idTag))`, so the seed needs the same `IDTAG_PEPPER` as Control.

The passwords are public, so the script refuses to run unless `SEED_ENVIRONMENT` is `local` or `dev` (`npm run db:seed` defaults it to `local`). In a built container, run `SEED_ENVIRONMENT=dev node apps/charging-control/dist/seed.js` with `DATABASE_URL` set, the same way as `migrate.js`. Never seed `prod`.

Docker: `docker build --build-arg APP=charging-control -t csms/charging-control .` (same for `ocpp-gateway`).
Terraform (validate only): `cd infrastructure/terraform/environments/dev && terraform init -backend=false && terraform validate`.

## Configuration

Control: `DATABASE_URL`, `INTERNAL_API_TOKEN`, `OPERATOR_API_TOKEN` (required, must differ), `IDTAG_PEPPER` (required, at least 32 bytes; secret `csms-<env>/idtag-pepper`), `PORT`, `DB_POOL_MAX`,
`HEARTBEAT_INTERVAL_SECONDS`, `BOOT_RETRY_INTERVAL_SECONDS`.
Gateway: `CONTROL_BASE_URL`, `INTERNAL_API_TOKEN` (required), `PORT`, `AUTH_TIMEOUT_MS`, `BOOT_TIMEOUT_MS`, `AUTHORIZE_TIMEOUT_MS`, `CONNECTIVITY_TIMEOUT_MS`, `CONNECTIVITY_THROTTLE_MS`,
`INBOUND_QUEUE_URL`, `AWS_REGION` (required), `SQS_ENDPOINT` (local emulator only), `PUBLISH_TIMEOUT_MS`,
`REQUIRE_FORWARDED_HTTPS`, `MAX_PAYLOAD_BYTES`, `MAX_QUEUED_CALLS`, `PING_INTERVAL_MS`, `DRAIN_TIMEOUT_MS`.

Event Processor: `INBOUND_QUEUE_URL`, `AWS_REGION`, `CONTROL_BASE_URL`, `INTERNAL_API_TOKEN` (required), `SQS_ENDPOINT`,
`CONTROL_TIMEOUT_MS`, `SQS_WAIT_TIME_SECONDS`, `SQS_BATCH_SIZE`, `PROCESSOR_CONCURRENCY`, `RETRY_BACKOFF_BASE_SECONDS`,
`RETRY_BACKOFF_MAX_SECONDS`.
