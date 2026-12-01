#!/usr/bin/env bash
# Pause the DEV environment: scale ECS to 0, remove the NAT gateway, then stop RDS.
# Safe to re-run. See docs/DEV-PAUSE-RESUME.md.
set -euo pipefail
usage() { echo "Usage: scripts/pause-dev.sh [--yes]   (--yes passes -auto-approve to terraform)"; }
# shellcheck source=lib/dev-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/dev-common.sh"
parse_args "$@"
preflight

log "1/3 terraform apply -var-file=pause.tfvars (ECS to 0, NAT gateway removed)"
tf_apply pause.tfvars

log "2/3 waiting for ECS services to drain: $ECS_SERVICES"
wait_ecs_stable

log "3/3 stopping RDS $DB_IDENTIFIER"
status="$(db_status)"
case "$status" in
  available)
    aws_cli rds stop-db-instance --db-instance-identifier "$DB_IDENTIFIER" >/dev/null
    wait_db_status stopped ;;
  stopped) log "RDS already stopped" ;;
  stopping) wait_db_status stopped ;;
  starting) wait_db_status available
            aws_cli rds stop-db-instance --db-instance-identifier "$DB_IDENTIFIER" >/dev/null
            wait_db_status stopped ;;
  *) die "RDS $DB_IDENTIFIER is in state '$status'; not stopping it" ;;
esac

log "DEV paused. AWS restarts a stopped RDS instance after 7 days; re-run this script if that happens."
