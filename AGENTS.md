# AGENTS.md

Private-network CPO charging station management system (OCPP 1.6J / 2.0.1) on AWS. Phase 0, the Phase 1 slice (BootNotification, Heartbeat) and Phase 2 (authorized session over OCPP 1.6J: Authorize, StartTransaction, and StatusNotification, MeterValues and StopTransaction through SQS and the Event Processor) and Phase 3 (OCPP 2.0.1 next to 1.6J: BootNotification, Heartbeat, Authorize, TransactionEvent Started synchronous, Updated/Ended, StatusNotification and MeterValues through SQS, with seqNo-ordered projection and incomplete-session detection; see ADR 0007) and Phase 4 (outbound operations: RemoteStart/RemoteStop for 1.6J and RequestStartTransaction/RequestStopTransaction for 2.0.1, fencing epoch in PostgreSQL, Redis lease as a routing hint, the Command & Reconciliation Coordinator with the outbox publisher and the command-work queue, Indeterminate outcome tracking; see ADR 0008, Accepted) are built. Phases 2, 3 and 4 are deployed to dev, including Redis (ElastiCache) and the Coordinator (Terraform applied 2026-12-08). Late authorization in TransactionEvent is deliberately not built (ADR 0007 F1). Reset and ChangeAvailability are not built, and commands are never resent. Phase 5 (station-level reservations, ADR 0009, Proposed) is in progress: the pure domain rules, the driver group token the OCPP 2.0.1 authorization evidence, the post-boot reservation capability probe the slot capacity view, the delivery of ReserveNow and CancelReservation (migration 0012), and the operator API to reserve a station for a driver (tasks 5 and 6, OCPP 1.6 and 2.0.1; off unless RESERVATIONS_ENABLED; a ReserveNow waits for a capability probe on the current connection; parentIdTag or groupIdToken is returned to the driver's RFID; a 2.0.1 station stays unreservable until it answers the unverified NonEvseSpecific variable) exist. A started session consumes the driver's reservation, operators can cancel, and the Coordinator's sweep expires reservations (tasks 7 to 9; acceptance in tests/integration/phase5-acceptance.test.ts). Real-station use waits for the open protocol items of ADR 0009. Phase 6 (operations: OpenTelemetry traces, metrics and logs to CloudWatch, operational incidents, reconciliation that only detects, alarms; ADR 0010, Proposed) is built in code and Terraform; the AWS side is not applied: the telemetry foundation exists (OTEL bootstrap, label-checked metric helpers, trace propagation across HTTP, SQS, the outbox and Redis wakeups, migration 0015, a local collector; telemetry is off unless TELEMETRY_ENABLED=true), the Gateway, Processor, Control and Coordinator emit the metrics and log events listed in docs/OBSERVABILITY.md, and Control serves the operational summary (GET /internal/operations/summary) that the Coordinator turns into the P0 gauges. Control detects operational incidents (ADR 0010 D8; migration 0016) that the Coordinator's reconcile loop triggers and operators list, acknowledge and resolve (`/api/v1/incidents`); reconciliation only detects and never closes or changes a session. The Terraform for the ADOT sidecar, the SNS topic, the alarms and the dashboard exists and was planned against dev, but is **not applied** (it needs approval); the Phase 6 acceptance story is `tests/integration/phase6-acceptance.test.ts`. Phases 7 and later are not built yet.

## Layout

Details: [docs/architecture.md](docs/architecture.md).

```
apps/ocpp-gateway        WebSocket / OCPP-J adapter (protocol only; no business rules)
apps/charging-control    Fastify HTTP API; domain modules; owns all DB writes
apps/charging-event-processor  SQS consumer: inbound queue -> Control /internal/ocpp/events
apps/comm-recon-coordinator  Outbox publisher, command-work job consumer, sweep (ADR 0008); no HTTP API
packages/contracts       Version-independent DTOs and event envelopes (zod)
packages/ocpp-1.6        Frames, error codes, schemas, 1.6 <-> canonical adapters
packages/ocpp-2.0.1      2.0.1 frames, error codes, OCA schemas, 2.0.1 <-> canonical adapters
packages/domain/stations Pure station rules and repository port (no I/O)
packages/domain/access   Drivers, RFID tags, authorization decision, repository port
packages/domain/commands Remote command state machine, matching, timings, repository port
packages/domain/incidents Incident state machine, detector run, repository ports, operational summary types (Phase 6, ADR 0010)
packages/domain/reservations Reservation state, slot capacity, admission, session matching, repository port (Phase 5, ADR 0009)
packages/domain/sessions Charging sessions, stop/meter/status rules, 2.0.1 seqNo projection, repository ports
packages/messaging       SQS publisher port and long-polling consumer (AWS SDK v3)
packages/persistence     pg pool, transactions, migrator, SQL migrations, repositories
packages/observability   Structured logger with redaction, OTEL bootstrap, trace propagation helpers, label-checked metrics
tests/                   protocol, integration, reliability, parity, smoke, support
infrastructure/terraform dev environment (applied); no prod environment yet
```

## Commands

```bash
npm run typecheck         # tsc -b plus tests project
npm run lint              # eslint
npm run test:unit         # no database needed
npm run db:up             # start PostgreSQL and ElasticMQ (docker compose)
npm run test:integration  # needs db:up
npm run local:up          # full local environment: install, build, containers, migrate, seed, start the 4 services
```

## Workflow rules

Source of truth: [docs/DELIVERY.md](docs/DELIVERY.md) section 9. Same IDs; update both in the same pull request (W5).

- **W1.** Each change starts in a new git worktree on a dedicated branch.
- **W2.** Verify the change with the methods explicitly provided for it. If none are provided, run the existing tests. Do this before opening a pull request.
- **W3.** Open a GitHub pull request after verification. A human reviews every pull request before merge, including AI-assisted ones.
- **W4.** Every architectural change gets an ADR in `docs/adr/`.
- **W5.** When W1 to W4, L1, L2, P1 or E1 change, update `docs/DELIVERY.md`, the Steering_Files in `.kiro/steering/` and `AGENTS.md` in the same pull request.
- **PR template.** Every pull request uses `.github/pull_request_template.md` (impacted functionality, regression risk, test coverage, infrastructure, checklist). Details: `.kiro/steering/workflow.md`.
- **R1.** A change to retry, idempotency, locking, timeout or capacity behaviour updates [RELIABILITY](docs/RELIABILITY.md) in the same pull request.
- **E1.** Non-production environments, emulators and test infrastructure use the same applicable resource configuration as production. A change to a production resource configuration is applied to every mock, emulator and non-production copy in the same pull request. Any exception is documented in the deviating configuration or code, with the reason. Details: [docs/ENVIRONMENTS.md](docs/ENVIRONMENTS.md) section 9.
- **L1.** Use pessimistic locking (`SELECT ... FOR UPDATE`) for short per-station serialization, such as boot handling across gateway replicas.
- **L2.** Use optimistic row-version locking for low-contention updates.
- **P1.** Application and domain code depend on repository ports, not on database clients.

## Boundaries

- Do not change source, Terraform or CI outside the scope of your task.
- Do not install skills without approval.
- No production actions (no Terraform apply to `prod`, no deploys).
- Ask before architectural changes.
- Humans review every pull request; agents do not merge.

## Documentation index

- [docs/architecture.md](docs/architecture.md): architecture baseline
- [docs/ENVIRONMENTS.md](docs/ENVIRONMENTS.md): environments
- [docs/DEV-PAUSE-RESUME.md](docs/DEV-PAUSE-RESUME.md): pause and resume the dev environment
- [docs/DELIVERY.md](docs/DELIVERY.md): pipeline, quality gates, workflow rules
- [docs/RELIABILITY.md](docs/RELIABILITY.md): retry, idempotency, locking, timeouts, capacity
- [docs/RUNBOOK-DLQ.md](docs/RUNBOOK-DLQ.md): what to do with a dead-letter queue alarm, and how to redrive
- [docs/OBSERVABILITY.md](docs/OBSERVABILITY.md): telemetry conventions, metric, span and log catalogue, incidents
- [docs/TESTING.md](docs/TESTING.md): test layers and commands
- [docs/adr/README.md](docs/adr/README.md): architecture decision records
