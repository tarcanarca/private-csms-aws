# shellcheck shell=bash
# Shared helpers for pause-dev.sh and resume-dev.sh. Source this file; do not run it.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TF_DIR="${TF_DIR:-$REPO_ROOT/infrastructure/terraform/environments/dev}"
DB_IDENTIFIER="${DB_IDENTIFIER:-csms-dev}"      # modules/database: identifier = var.name = local.name
ECS_CLUSTER="${ECS_CLUSTER:-csms-dev}"          # aws_ecs_cluster.this
ECS_SERVICES="${ECS_SERVICES:-ocpp-gateway charging-control charging-event-processor comm-recon-coordinator}"
POLL_SECONDS="${POLL_SECONDS:-15}"
DB_TIMEOUT_SECONDS="${DB_TIMEOUT_SECONDS:-1500}"

# Read a simple `key = "value"` assignment from terraform.tfvars (ignores commented lines).
tfvar() {
  awk -F'=' -v k="$1" '
    $1 ~ "^[[:space:]]*" k "[[:space:]]*$" { v=$2; gsub(/^[[:space:]]*"|"[[:space:]]*$/, "", v); print v; exit }
  ' "$TF_DIR/terraform.tfvars" 2>/dev/null || true
}

AWS_PROFILE_NAME="${AWS_PROFILE:-$(tfvar profile)}"
AWS_REGION_NAME="${AWS_REGION:-${AWS_DEFAULT_REGION:-$(tfvar region)}}"

aws_cli() {
  local args=()
  [[ -n "$AWS_PROFILE_NAME" ]] && args+=(--profile "$AWS_PROFILE_NAME")
  [[ -n "$AWS_REGION_NAME" ]] && args+=(--region "$AWS_REGION_NAME")
  aws "${args[@]}" "$@"
}

log() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }
# A warning that is also an annotation in GitHub Actions.
warn() {
  log "WARNING: $*" >&2
  [[ -n "${GITHUB_ACTIONS:-}" ]] && printf '::warning::%s\n' "$*" || true
}
die() { log "ERROR: $*" >&2; exit 1; }

parse_args() {
  TF_APPROVE=()
  for a in "$@"; do
    case "$a" in
      --yes | -y) TF_APPROVE=(-auto-approve) ;;
      -h | --help) usage; exit 0 ;;
      *) die "unknown argument: $a" ;;
    esac
  done
}

preflight() {
  command -v terraform >/dev/null || die "terraform not found"
  command -v aws >/dev/null || die "aws CLI not found"
  [[ -n "$AWS_REGION_NAME" ]] || die "no region: set AWS_REGION or region in $TF_DIR/terraform.tfvars"
  aws_cli sts get-caller-identity >/dev/null || die "AWS credentials are not usable (profile: ${AWS_PROFILE_NAME:-default})"
}

tf_apply() { # $1 = var-file name inside TF_DIR
  (cd "$TF_DIR" && terraform apply -input=false -var-file="$1" ${TF_APPROVE[@]+"${TF_APPROVE[@]}"})
}

# Prints the RDS status (available, stopped, stopping, starting, ...). Fails if the instance does not exist.
db_status() {
  aws_cli rds describe-db-instances --db-instance-identifier "$DB_IDENTIFIER" \
    --query 'DBInstances[0].DBInstanceStatus' --output text
}

# AWS CLI has no db-instance-stopped waiter, so poll.
wait_db_status() { # $1 = wanted status
  local waited=0 s
  while true; do
    s="$(db_status)"
    [[ "$s" == "$1" ]] && return 0
    ((waited >= DB_TIMEOUT_SECONDS)) && die "timed out after ${DB_TIMEOUT_SECONDS}s waiting for RDS '$DB_IDENTIFIER' to be '$1' (now '$s')"
    log "RDS $DB_IDENTIFIER is '$s', waiting for '$1'..."
    sleep "$POLL_SECONDS"
    waited=$((waited + POLL_SECONDS))
  done
}

wait_ecs_stable() {
  # shellcheck disable=SC2086
  aws_cli ecs wait services-stable --cluster "$ECS_CLUSTER" --services $ECS_SERVICES
}
