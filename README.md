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
connectors are exposed through the operator API. Phases 3 and later are **not built yet**. See ADR 0001 and ADR 0006.

## Layout

```
apps/ocpp-gateway        WebSocket / OCPP-J adapter (protocol only; no business rules)
apps/charging-control    Fastify HTTP API; domain modules; owns all DB writes
apps/charging-event-processor  SQS consumer: inbound queue -> Control /internal/ocpp/events
packages/contracts       Version-independent DTOs and event envelopes (zod)
packages/ocpp-1.6        Frames, error codes, OCA JSON schemas, 1.6 <-> canonical adapters
packages/domain/stations Pure station rules and repository port (no I/O)
packages/domain/access   Drivers, RFID tags, authorization decision, repository port
packages/domain/sessions Charging sessions, stop/meter/status rules, repository ports
packages/messaging       SQS publisher port and long-polling consumer (AWS SDK v3)
packages/persistence     pg pool, transactions, migrator, SQL migrations, repositories
packages/observability   Structured logger with redaction
tests/                   protocol (contract), integration, reliability (failure paths), support (charger harness)
infrastructure/terraform Skeleton (network, 2 ALBs, ECS, RDS); validated, never applied
```

## Run it

```bash
npm ci
npm run db:up                  # PostgreSQL 16 on localhost:5433 and ElasticMQ (SQS) on localhost:9324
npm run build
npm run typecheck && npm run lint
npm test                       # unit + protocol contract + integration + failure-path (needs db:up)
npm run test:unit              # no database needed

# run the real processes
export DATABASE_URL=postgres://csms:csms@localhost:5433/csms INTERNAL_API_TOKEN=dev-internal OPERATOR_API_TOKEN=dev-operator \
  IDTAG_PEPPER=local-dev-pepper-at-least-32-bytes-long
npm run migrate
npm run db:seed                # optional: demo stations DEMO-001.. and demo RFID tags (see "Demo data")
PORT=8080 node apps/charging-control/dist/main.js &
# create the local inbound queue once (ElasticMQ); in AWS it is csms-<env>-inbound with a DLQ
curl -s 'http://127.0.0.1:9324/?Action=CreateQueue&QueueName=csms-local-inbound' >/dev/null
export INBOUND_QUEUE_URL=http://127.0.0.1:9324/000000000000/csms-local-inbound SQS_ENDPOINT=http://127.0.0.1:9324 AWS_REGION=elasticmq
CONTROL_BASE_URL=http://127.0.0.1:8080 PORT=9001 node apps/ocpp-gateway/dist/main.js &
CONTROL_BASE_URL=http://127.0.0.1:8080 node apps/charging-event-processor/dist/main.js &
curl -s -XPOST localhost:8080/api/v1/stations -H 'authorization: Bearer dev-operator' \
  -H 'content-type: application/json' -d '{"stationId":"CP001"}'    # returns the one-time password
# connect a charger to ws://localhost:9001/ocpp/CP001 with subprotocol ocpp1.6 and Basic auth CP001:<password>
```

### Demo data
`npm run db:seed` creates six demo stations (run `npm run migrate` first). It is idempotent: a re-run resets each demo station's status and credential and leaves boot-derived data (vendor, boot count) alone.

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
