# Architecture Decision Records

An ADR records one architecture decision, its context and its consequences. New ADRs start from [TEMPLATE.md](TEMPLATE.md).

## Index

| Number | Title | Status | Link |
|---|---|---|---|
| 0001 | Phase 0/1 defaults and resolutions | Accepted (provisional defaults) | [0001-phase-0-1-decisions.md](0001-phase-0-1-decisions.md) |
| 0002 | Keep pessimistic row locking in `lockStation()` | Accepted | [0002-locking-strategy.md](0002-locking-strategy.md) |
| 0003 | Introduce a repository port between persistence and the station service | Accepted; implemented | [0003-repository-port.md](0003-repository-port.md) |
| 0004 | Single AWS account with per-environment isolation | Accepted | [0004-single-aws-account-environments.md](0004-single-aws-account-environments.md) |
| 0005 | CD owns the running image of the dev ECS services | Accepted | [0005-cd-owns-running-image.md](0005-cd-owns-running-image.md) |
| 0006 | Phase 2 decisions (authorized session, OCPP 1.6J) | Accepted | [0006-phase-2-authorized-session.md](0006-phase-2-authorized-session.md) |
| 0007 | Phase 3 decisions (OCPP 2.0.1) | Accepted | [0007-phase-3-ocpp-201.md](0007-phase-3-ocpp-201.md) |
| 0008 | Phase 4 decisions (outbound operations) | Accepted | [0008-phase-4-outbound-operations.md](0008-phase-4-outbound-operations.md) |
| 0009 | Phase 5 decisions (station-level reservations) | Proposed | [0009-phase-5-station-reservations.md](0009-phase-5-station-reservations.md) |
| 0010 | Phase 6 decisions (operations: telemetry, incidents, reconciliation, alarms) | Proposed | [0010-phase-6-operations.md](0010-phase-6-operations.md) |

ADR 0001 has a different shape from the others. It is a single document that collects several Phase 0/1 decisions
(ambiguity resolutions and open owner decisions) and uses a one-line `Status:` header instead of the
Status / Date / Deciders / Context sections defined in the template. ADRs 0002 to 0010 follow the template.

## Numbering rule

ADR numbers are sequential four-digit numbers (0001, 0002, ...) and are never reused. A rejected, withdrawn or
superseded ADR keeps its number. To change an accepted decision, write a new ADR and set the old one's Status to
"Superseded by NNNN".
