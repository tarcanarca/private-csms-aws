## Summary

<!-- What changed and why. -->

## Impacted functionality

<!-- One bullet per behaviour a user or station can observe, so the reviewer can verify by hand without reading each change.
     Group by area: gateway, processor and control, read API, and existing flows that were refactored.
     Each bullet says what to check, e.g. "send Ended before Updated, read the session, expect Incomplete". -->

## Regression risk

<!-- Existing behaviour this change touches, or "None". -->

## How to try it locally

<!-- Command and steps, e.g. `npm run local:up`, then a smoke script or request. -->

## Test coverage

<!-- One row per behaviour change. Layer: unit, integration, protocol, reliability or parity. -->

| Behaviour change | Test (file and name) | Layer |
| ---------------- | -------------------- | ----- |
|                  |                      |       |

**Not covered:** <!-- What has no test, and why. Or "None". -->

## Infrastructure

<!-- Tick every area this PR changes. For each ticked box, add the dev apply status ("not applied", "planned" or "applied"), a rollback note, and the E1 parity test where one applies. -->

- [ ] Terraform / AWS resources:
- [ ] `infrastructure/config`:
- [ ] Local tool changes (e.g. ElasticMQ):
- [ ] SQL migrations:
  - **Existing data:** <!-- What happens to rows already in the database. -->
  - **Backward compatible with the running version:** <!-- Yes or no, with the reason. Matters when deploys are staged. -->
- [ ] CI or workflows:
- [ ] IAM or secrets:
- [ ] None

## Checklist

Rules are defined in [docs/DELIVERY.md](../docs/DELIVERY.md#9-workflow-rules) (section 9, Workflow rules).

- [ ] **Verification (W2):** I verified this change before opening the PR. Method used (tests run, commands, manual checks):
  <!-- e.g. npm run typecheck, npm run lint, npm run test:unit -->
- [ ] **ADR (W4):** Architectural change has an ADR: <!-- link --> or "not applicable".
- [ ] **Reliability (R1):** Retry, idempotency, locking, timeout or capacity behaviour changed, and `docs/RELIABILITY.md` is updated in this PR, or "not applicable".
- [ ] **Reliability tests (R1):** Every R1 row added or changed in `docs/RELIABILITY.md` has a test listed under Test coverage, or a stated reason it has none: <!-- reason, or "not applicable" -->
- [ ] **Rules and agent docs (W5):** If workflow, locking or PR rules changed (W1 to W4, L1, L2, P1), `docs/DELIVERY.md`, `.kiro/steering/` and `AGENTS.md` are updated in this PR, or "not applicable".
- [ ] **Assumptions:** Every `**Assumption:**` statement added in docs is listed below.
- [ ] **Human review (W3):** A human reviewer is requested. This applies to AI-assisted PRs too.

## Assumptions

<!-- List each assumption, or write "None". -->
