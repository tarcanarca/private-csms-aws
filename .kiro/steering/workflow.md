---
inclusion: always
---

# Workflow rules

Condensed copy of section 9 of [DELIVERY](../../docs/DELIVERY.md), which is the source of truth. Keep the IDs and rule wording identical (W5).

## W1. New worktree per change

- **Rule:** Each change starts in a new git worktree on a dedicated branch.

## W2. Verify before the pull request

- **Rule:** Verify the change with the methods explicitly provided for it. If none are provided, run the existing tests. Do this before opening a pull request.

## W3. Pull request and human review

- **Rule:** Open a GitHub pull request after verification. A human reviews every pull request before merge, including AI-assisted ones.

## W4. ADR for architectural changes

- **Rule:** Every architectural change gets an ADR in `docs/adr/`.

## W5. Keep the rule copies in sync

- **Rule:** When W1 to W4, L1, L2, P1 or E1 change, update this document, the Steering_Files in `.kiro/steering/` and `AGENTS.md` in the same pull request.

## R1. Reliability document stays current

- **Rule:** A change to retry, idempotency, locking, timeout or capacity behaviour updates [RELIABILITY](../../docs/RELIABILITY.md) in the same pull request.

## E1. Environment configuration parity
- **Rule:** Non-production environments, emulators and test infrastructure use the same applicable resource configuration as production. A change to a production resource configuration is applied to every mock, emulator and non-production copy in the same pull request. Any exception is documented in the deviating configuration or code, with the reason.
- Details and checklist: [environment-parity](environment-parity.md).
## Pull request description

List unverified statements as assumptions in the PR description, together with the verification performed.

Use the repository template [`.github/pull_request_template.md`](../../.github/pull_request_template.md) for every pull request and fill in every section (the web UI applies it; with `gh pr create --body-file`, start from its content):

- **Summary**, **Impacted functionality** (one bullet per observable behaviour, so the reviewer can verify by hand), **Regression risk**, **How to try it locally**.
- **Test coverage**: one table row per behaviour change (file and test name, layer: unit, integration, protocol, reliability or parity), plus **Not covered**.
- **Infrastructure**: tick each area changed (Terraform, `infrastructure/config`, local tools, SQL migrations, CI, IAM or secrets). For each, give the dev apply status (not applied, planned, applied), a rollback note and the E1 parity test. For migrations, state what happens to existing data and whether the change is backward compatible with the running version.
- **Checklist**: W2 verification, W4 ADR, R1 reliability doc and R1 reliability tests (every changed RELIABILITY row has a listed test or a stated reason), W5 rule copies, assumptions, W3 human review.
- When the PR is stacked on another PR, say so in the Summary and name the base branch.
- If the template changes, update this section in the same pull request.
