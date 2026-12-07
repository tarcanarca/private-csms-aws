---
inclusion: always
---

# Environment configuration parity (E1)

Source of truth: [ENVIRONMENTS section 9](../../docs/ENVIRONMENTS.md). Rule E1 is listed in [DELIVERY section 9](../../docs/DELIVERY.md); keep the wording identical (W5).

## Specification

All non-production environments that simulate, mock, or emulate production infrastructure must use the same applicable resource configuration as production.

This includes:

- Automated test mocks and test infrastructure
- Local development environments
- Development, staging, and other non-production environments
- Infrastructure emulators, such as ElasticMQ queues

When a production resource configuration is added, changed, or removed, the equivalent configuration must be applied to every relevant mock, emulator, and non-production resource.

For example, if a production Amazon SQS queue defines a `RedrivePolicy` with a dead-letter queue and maximum receive count, the corresponding ElasticMQ queue used locally and in tests must define the same `RedrivePolicy` behavior.

Configuration may differ only where the difference is intentional and required by the environment. Any exception must be documented in the configuration or accompanying code, including why production parity is not applicable.

## When you touch infrastructure

1. Emulated resource settings live once under `infrastructure/config/` (today: `inbound-queue.json` and `redis.json`). Terraform reads that file; do not hard-code the values in Terraform.
2. Apply the change to every copy listed in ENVIRONMENTS section 9: Terraform, `infrastructure/local/` (ElasticMQ), `tests/support/` (test queues).
3. Extend `tests/parity/` so the setting is checked.
4. Document any exception in the deviating file and in the ENVIRONMENTS table, with the reason.
5. Adding a new emulated resource (Redis, added in Phase 4, is the worked example: `redis.json`, compose service, `tests/support/redis.ts`, `tests/parity/redis.test.ts`) means a new shared definition, local and test copies, and a parity test in the same pull request.
