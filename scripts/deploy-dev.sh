#!/usr/bin/env bash
# Deploy an image tag to DEV: register new task definition revisions, run migrations, update the ECS services (the coordinator only once it is provisioned).
# Used by .github/workflows/cd.yml; can also be run locally (uses the profile from terraform.tfvars, i.e. free-csms).
# Terraform is not used (ADR 0005). See docs/DELIVERY.md.
#
#   scripts/deploy-dev.sh --tag 3f2a9c1 [--dry-run]
#
# Order: preflight, register revisions, migrate (one-off task, must exit 0), update services, wait for rollout.
# --dry-run runs the read-only preflight and prints the task definitions it would register. It changes nothing.
set -euo pipefail
usage() { echo "Usage: scripts/deploy-dev.sh --tag <image-tag> [--dry-run]"; }
# shellcheck source=lib/dev-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/dev-common.sh"

# Services and the ECR repository each one runs (family, service, container and repository share one name).
GATEWAY="ocpp-gateway"
CONTROL="charging-control"
PROCESSOR="charging-event-processor"
# PROCESSOR is the last of the three that always exist; $COORDINATOR (dev-common.sh) is optional, see COORDINATOR_ON.
MIGRATE_COMMAND='["node","apps/charging-control/dist/migrate.js"]'
MIGRATE_TIMEOUT_SECONDS="${MIGRATE_TIMEOUT_SECONDS:-600}"
DEPLOY_TIMEOUT_SECONDS="${DEPLOY_TIMEOUT_SECONDS:-1200}"

TAG=""
DRY_RUN=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --tag) [[ $# -ge 2 ]] || die "--tag needs a value"; TAG="$2"; shift 2 ;;
    --dry-run) DRY_RUN=true; shift ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; die "unknown argument: $1" ;;
  esac
done
[[ -n "$TAG" ]] || { usage >&2; die "--tag is required"; }
[[ "$TAG" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] || die "invalid image tag: '$TAG'"
[[ "$TAG" != "latest" ]] || die "'latest' is mutable; deploy an immutable tag"

command -v aws >/dev/null || die "aws CLI not found"
command -v jq >/dev/null || die "jq not found"
[[ -n "$AWS_REGION_NAME" ]] || die "no region: set AWS_REGION or region in $TF_DIR/terraform.tfvars"

summary() { [[ -n "${GITHUB_STEP_SUMMARY:-}" ]] && printf '%s\n' "$*" >> "$GITHUB_STEP_SUMMARY" || true; }

ACCOUNT_ID="$(aws_cli sts get-caller-identity --query Account --output text)" || die "AWS credentials are not usable (profile: ${AWS_PROFILE_NAME:-default})"
REGISTRY="$ACCOUNT_ID.dkr.ecr.$AWS_REGION_NAME.amazonaws.com"
log "Deploying tag '$TAG' to cluster '$ECS_CLUSTER' (account $ACCOUNT_ID, $AWS_REGION_NAME)$($DRY_RUN && echo ' [dry run]')"

# The coordinator exists only after its Terraform is applied (Phase 4). Until then the deploy is exactly the three-service one.
COORDINATOR_ON=false
SKIP_COORDINATOR=false # true: provisioned but no image for this tag; wait_ecs_stable (dev-common.sh) then ignores it
if coordinator_provisioned; then COORDINATOR_ON=true; else log "skipping coordinator: not provisioned"; fi
# ---- 1. Preflight -------------------------------------------------------------------------------
APPS=("$GATEWAY" "$CONTROL" "$PROCESSOR")
COORDINATOR_SKIP_REASON=""
image_exists() { # $1 = repository; returns 0 present, 2 ImageNotFoundException, dies on any other error
  local out
  if ! out="$(aws_cli ecr describe-images --repository-name "$1" --image-ids imageTag="$TAG" 2>&1)"; then
    grep -q ImageNotFoundException <<<"$out" && return 2
    die "cannot check image $1:$TAG: $out"
  fi
  return 0
}
for app in "${APPS[@]}"; do
  rc=0
  image_exists "$app" || rc=$?
  ((rc == 0)) || die "image $REGISTRY/$app:$TAG does not exist in ECR"
  log "image ok: $REGISTRY/$app:$TAG"
done
if $COORDINATOR_ON; then
  # Rollback safety: a tag from before Phase 4 has no coordinator image. Deploying it must still work for the other three
  # services, so the coordinator is left untouched (it keeps running its current revision).
  rc=0
  image_exists "$COORDINATOR" || rc=$?
  if ((rc == 0)); then
    APPS+=("$COORDINATOR")
    log "image ok: $REGISTRY/$COORDINATOR:$TAG"
  else
    COORDINATOR_ON=false
    SKIP_COORDINATOR=true
    COORDINATOR_SKIP_REASON="no image $REGISTRY/$COORDINATOR:$TAG in ECR (tag predates the coordinator?); its service was left untouched"
    warn "skipping $COORDINATOR: $COORDINATOR_SKIP_REASON"
  fi
fi
for svc in "${APPS[@]}"; do
  # shellcheck disable=SC2016 # backticks are JMESPath literals, not shell
  desired="$(aws_cli ecs describe-services --cluster "$ECS_CLUSTER" --services "$svc" \
    --query 'services[?status==`ACTIVE`] | [0].desiredCount' --output text)"
  [[ "$desired" =~ ^[0-9]+$ ]] || die "service $svc is not ACTIVE in cluster $ECS_CLUSTER"
  ((desired > 0)) || die "service $svc has desiredCount 0: dev is paused. Resume it first (scripts/resume-dev.sh, docs/DEV-PAUSE-RESUME.md)."
  log "service ok: $svc desiredCount=$desired"
done

# ---- 2. New task definition revisions -------------------------------------------------------------
# Copy the latest ACTIVE revision of the family and change only the container image.
new_task_definition() { # $1 = family (= container name = repository)
  local family="$1"
  aws_cli ecs describe-task-definition --task-definition "$family" --query taskDefinition --output json |
    jq -c --arg name "$family" --arg image "$REGISTRY/$family:$TAG" '
      if any(.containerDefinitions[]; .name == $name) then . else error("container \($name) not found") end
      | del(.taskDefinitionArn, .revision, .status, .requiresAttributes, .compatibilities,
            .registeredAt, .registeredBy, .deregisteredAt)
      | .containerDefinitions |= map(if .name == $name then .image = $image else . end)'
}
register() { # $1 = task definition JSON; prints the new revision ARN
  aws_cli ecs register-task-definition --cli-input-json "$1" --query taskDefinition.taskDefinitionArn --output text
}

GATEWAY_JSON="$(new_task_definition "$GATEWAY")"
CONTROL_JSON="$(new_task_definition "$CONTROL")"
PROCESSOR_JSON="$(new_task_definition "$PROCESSOR")"
COORDINATOR_JSON=""
$COORDINATOR_ON && COORDINATOR_JSON="$(new_task_definition "$COORDINATOR")"
if $DRY_RUN; then
  [[ -n "$COORDINATOR_SKIP_REASON" ]] && log "dry run: the coordinator would be skipped ($COORDINATOR_SKIP_REASON)"
  log "dry run: would register these task definitions, run migrations on the $CONTROL one, then update the services"
  jq . <<<"$GATEWAY_JSON"
  jq . <<<"$CONTROL_JSON"
  jq . <<<"$PROCESSOR_JSON"
  $COORDINATOR_ON && jq . <<<"$COORDINATOR_JSON"
  exit 0
fi
GATEWAY_ARN="$(register "$GATEWAY_JSON")"
CONTROL_ARN="$(register "$CONTROL_JSON")"
PROCESSOR_ARN="$(register "$PROCESSOR_JSON")"
log "registered $GATEWAY_ARN"
log "registered $CONTROL_ARN"
log "registered $PROCESSOR_ARN"
COORDINATOR_ARN=""
if $COORDINATOR_ON; then
  COORDINATOR_ARN="$(register "$COORDINATOR_JSON")"
  log "registered $COORDINATOR_ARN"
fi

# ---- 3. Migrations (required; no service changes unless exit code 0) ---------------------------------
log "running migrations as a one-off task on $CONTROL_ARN"
NETWORK="$(aws_cli ecs describe-services --cluster "$ECS_CLUSTER" --services "$CONTROL" \
  --query 'services[0].networkConfiguration' --output json)"
OVERRIDES="$(jq -cn --arg name "$CONTROL" --argjson cmd "$MIGRATE_COMMAND" '{containerOverrides: [{name: $name, command: $cmd}]}')"
RUN="$(aws_cli ecs run-task --cluster "$ECS_CLUSTER" --task-definition "$CONTROL_ARN" --launch-type FARGATE \
  --count 1 --started-by cd-dev --network-configuration "$NETWORK" --overrides "$OVERRIDES" --output json)"
if [[ "$(jq '.failures | length' <<<"$RUN")" != "0" ]]; then
  die "migration task did not start: $(jq -c .failures <<<"$RUN"). Services were not updated."
fi
TASK_ARN="$(jq -r '.tasks[0].taskArn' <<<"$RUN")"
TASK_ID="${TASK_ARN##*/}"
log "migration task $TASK_ID started; waiting up to ${MIGRATE_TIMEOUT_SECONDS}s"

waited=0
while true; do
  status="$(aws_cli ecs describe-tasks --cluster "$ECS_CLUSTER" --tasks "$TASK_ARN" --query 'tasks[0].lastStatus' --output text)"
  [[ "$status" == "STOPPED" ]] && break
  if ((waited >= MIGRATE_TIMEOUT_SECONDS)); then
    aws_cli ecs stop-task --cluster "$ECS_CLUSTER" --task "$TASK_ARN" --reason "cd-dev migration timeout" >/dev/null 2>&1 || true
    die "migration task $TASK_ID still '$status' after ${MIGRATE_TIMEOUT_SECONDS}s. Services were not updated."
  fi
  sleep 10
  waited=$((waited + 10))
done

LOG_GROUP="/csms/$CONTROL"
LOG_STREAM="$CONTROL/$CONTROL/$TASK_ID" # awslogs-stream-prefix/container-name/task-id
log "migration output ($LOG_GROUP $LOG_STREAM):"
aws_cli logs get-log-events --log-group-name "$LOG_GROUP" --log-stream-name "$LOG_STREAM" --limit 50 \
  --query 'events[].message' --output text 2>&1 | sed 's/^/    /' || true
EXIT_CODE="$(aws_cli ecs describe-tasks --cluster "$ECS_CLUSTER" --tasks "$TASK_ARN" \
  --query "tasks[0].containers[?name=='$CONTROL'] | [0].exitCode" --output text)"
if [[ "$EXIT_CODE" != "0" ]]; then
  reason="$(aws_cli ecs describe-tasks --cluster "$ECS_CLUSTER" --tasks "$TASK_ARN" --query 'tasks[0].stoppedReason' --output text)"
  summary "Migration failed (exit code $EXIT_CODE, $reason). Services were not updated. Logs: $LOG_GROUP $LOG_STREAM"
  die "migration failed (exit code $EXIT_CODE, stopped reason: $reason). Services were not updated."
fi
log "migrations complete"

# ---- 4. Update services ---------------------------------------------------------------------------
# No --desired-count: the count is owned by Terraform (paused or active).
aws_cli ecs update-service --cluster "$ECS_CLUSTER" --service "$CONTROL" --task-definition "$CONTROL_ARN" >/dev/null
aws_cli ecs update-service --cluster "$ECS_CLUSTER" --service "$GATEWAY" --task-definition "$GATEWAY_ARN" >/dev/null
aws_cli ecs update-service --cluster "$ECS_CLUSTER" --service "$PROCESSOR" --task-definition "$PROCESSOR_ARN" >/dev/null
# After Control (and the migrations), like the other workers.
$COORDINATOR_ON && aws_cli ecs update-service --cluster "$ECS_CLUSTER" --service "$COORDINATOR" --task-definition "$COORDINATOR_ARN" >/dev/null
log "services updated; waiting up to ${DEPLOY_TIMEOUT_SECONDS}s for the rollout"

# ---- 5. Wait for rollout; fail if the circuit breaker rolled back ------------------------------------
wait_rollout() { # $1 = service, $2 = task definition ARN
  local svc="$1" arn="$2" waited=0 state
  while true; do
    state="$(aws_cli ecs describe-services --cluster "$ECS_CLUSTER" --services "$svc" \
      --query "services[0].deployments[?taskDefinition=='$arn'] | [0].rolloutState" --output text)"
    case "$state" in
      COMPLETED) log "$svc: rollout COMPLETED"; return 0 ;;
      FAILED) return 1 ;;
      *) ;;
    esac
    ((waited >= DEPLOY_TIMEOUT_SECONDS)) && { log "$svc: timed out, rollout state '$state'"; return 1; }
    sleep "$POLL_SECONDS"
    waited=$((waited + POLL_SECONDS))
  done
}
failed=0
wait_rollout "$CONTROL" "$CONTROL_ARN" || failed=1
wait_rollout "$GATEWAY" "$GATEWAY_ARN" || failed=1
wait_rollout "$PROCESSOR" "$PROCESSOR_ARN" || failed=1
$COORDINATOR_ON && { wait_rollout "$COORDINATOR" "$COORDINATOR_ARN" || failed=1; }
if ((failed)); then
  summary "Deployment of $TAG failed or rolled back. Check ECS events for ${APPS[*]} in cluster $ECS_CLUSTER."
  die "deployment of $TAG did not complete (rollback or timeout). Check the ECS service events."
fi
wait_ecs_stable # old tasks drained
log "deployed $TAG: $GATEWAY, $CONTROL and $PROCESSOR are stable"
summary "Deployed \`$TAG\` to dev: \`$GATEWAY\` ($GATEWAY_ARN), \`$CONTROL\` ($CONTROL_ARN), \`$PROCESSOR\` ($PROCESSOR_ARN). Migrations ran first."
if $COORDINATOR_ON; then
  log "$COORDINATOR is stable"
  summary "Also deployed \`$COORDINATOR\` ($COORDINATOR_ARN)."
else
  summary "Skipped \`$COORDINATOR\`: ${COORDINATOR_SKIP_REASON:-not provisioned}."
fi
