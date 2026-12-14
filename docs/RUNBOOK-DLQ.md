# Runbook: dead-letter queues

Purpose: what to do when the `csms-<env>-inbound-dlq` or `csms-<env>-command-work-dlq` alarm fires, and how to redrive messages safely.
Status: written from the code and the queue configuration. **The commands have not been run against `dev`**; the alarms and the dashboard are planned, not applied (ADR 0010, `docs/OBSERVABILITY.md`). Check each command with `--help` before the first real use.
Related: [RELIABILITY](RELIABILITY.md) (retries and idempotency), [OBSERVABILITY](OBSERVABILITY.md) (alarms, incidents), [ADR 0006](adr/0006-phase-2-authorized-session.md), [ADR 0008](adr/0008-phase-4-outbound-operations.md).

All commands use the project's profile: `export AWS_PROFILE=free-csms AWS_REGION=eu-north-1`. Replace `<env>` with `dev` or `prod`.

## 1. What a message in a DLQ means

| Queue | Why a message lands there | Is it safe to redrive? |
|---|---|---|
| `csms-<env>-inbound-dlq` | The Event Processor received it `maxReceiveCount` (5) times without a successful answer from Control. Typical causes: Control answered 400 or 422 (invalid or conflicting event), Control answered 409 because the transaction was unknown the whole time, Control or the internal ALB was down for the whole retry window, or the envelope was unreadable. | Only after the cause is fixed, and never a message that Control refused as a conflict (see 3). |
| `csms-<env>-command-work-dlq` | The Coordinator's job consumer received a command job 5 times and the command was still `Queued` each time. The wakeup never produced a claim. | Usually pointless: the TTL sweep expires a command nobody claimed, and a reconnect lists `Queued` commands anyway. Redrive is harmless (the job handler acknowledges a job whose command is no longer `Queued`). |

Redrive only moves messages back to the source queue. It does not fix the cause, and a message that fails again returns to the DLQ after five more receives. The message retention is 4 days on the queues and 14 days on the DLQs (`infrastructure/config/*.json`); a message older than that is gone.

## 2. Look before you act

1. The alarm names the queue. Open the dashboard `csms-<env>` (section P1, "Queues") and check how many messages are waiting and how old the oldest is.
2. Read the open incidents: `GET /api/v1/incidents?state=Open`. An `InboxConflict` incident names the idempotency key of a conflicting event; its `subject` is the key.
3. Look at the messages without removing them. A receive with visibility timeout 0 leaves them available:

   ```bash
   aws sqs receive-message --queue-url "$DLQ_URL" --max-number-of-messages 10 \
     --visibility-timeout 0 --attribute-names All --message-attribute-names All
   ```

   Inbound envelopes hold the station id, the OCPP message id, the event type and the payload. They never hold a raw RFID tag. The message attributes `traceparent` and `x-correlation-id` let you find the request in X-Ray and in the logs (`correlationId`).
4. Find why Control refused it: search the Control log group `/csms/charging-control` for the correlation id, or for `event = "inbox.payload_conflict"` and `event = "inbound.rejected"` in `/csms/charging-event-processor`.

## 3. Decide per message

| What you found | Action |
|---|---|
| Control was unavailable for the whole window (outage, bad deploy) and is healthy now | Redrive (section 4). The inbox makes a resend idempotent: an event that was applied meanwhile answers `duplicate`. |
| `InboxConflict`: the same idempotency key with a different payload | **Do not redrive.** Control answers 422 every time. Decide which payload is true from the station's evidence, then resolve the incident with a reason: `POST /api/v1/incidents/:id/resolve`. Delete the message only after that. |
| 409 `unknown_transaction`: a `StopTransaction` or `MeterValues` for a transaction Control never stored | Check whether the `StartTransaction` was lost. If the session exists now, redrive; if not, the event is evidence of a session the CSMS never recorded: keep the message (it expires after 14 days) and raise it with the station owner. Do not invent a session. |
| 400 invalid event (schema) | A gateway or contract bug. Fix the code, deploy, then redrive. Redriving before the fix sends it straight back. |
| Unreadable envelope | Not recoverable. Save the body for the bug report, then delete it. |

## 4. Redrive

The DLQ allows redrive only to its own source queue (`redrive_allow_policy` byQueue in `modules/queue`).

```bash
SRC_ARN=$(aws sqs get-queue-attributes --queue-url "$QUEUE_URL" --attribute-names QueueArn --query Attributes.QueueArn --output text)
DLQ_ARN=$(aws sqs get-queue-attributes --queue-url "$DLQ_URL"   --attribute-names QueueArn --query Attributes.QueueArn --output text)

# Start with a low rate so a message that fails again cannot flood Control.
aws sqs start-message-move-task --source-arn "$DLQ_ARN" --destination-arn "$SRC_ARN" --max-number-of-messages-per-second 5
aws sqs list-message-move-tasks --source-arn "$DLQ_ARN"        # progress; the task handle is in the output
# aws sqs cancel-message-move-task --task-handle <handle>      # stop it if messages fail again
```

Afterwards:

1. Watch `csms.inbound.outcome` (`applied`, `duplicate` are good; `retry` and `poison` are not) and the age of the oldest message.
2. When the DLQ is empty, the alarm returns to OK on its own. If it does not, messages failed again: go back to section 2 with the new evidence.
3. Write down what happened in the incident that was open, if there was one, and resolve it.

## 5. Not covered

- A message that was deleted from the DLQ cannot be restored.
- This runbook has no procedure for purging a DLQ in bulk; do not use `purge-queue` without agreeing the loss first.
- Alarm notification delivery depends on the SNS subscription being confirmed (`alert_email`), which Terraform cannot do.
