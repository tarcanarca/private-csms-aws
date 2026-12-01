#!/usr/bin/env bash
# Resume the DEV environment: start RDS, wait until available, then terraform apply (paused=false).
# Safe to re-run. See docs/DEV-PAUSE-RESUME.md.
set -euo pipefail
usage() { echo "Usage: scripts/resume-dev.sh [--yes]   (--yes passes -auto-approve to terraform)"; }
# shellcheck source=lib/dev-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/dev-common.sh"
parse_args "$@"
preflight

log "1/3 starting RDS $DB_IDENTIFIER"
status="$(db_status)"
case "$status" in
  stopped) aws_cli rds start-db-instance --db-instance-identifier "$DB_IDENTIFIER" >/dev/null ;;
  stopping) wait_db_status stopped
            aws_cli rds start-db-instance --db-instance-identifier "$DB_IDENTIFIER" >/dev/null ;;
  available | starting) log "RDS is '$status'; no start needed" ;;
  *) die "RDS $DB_IDENTIFIER is in state '$status'; not starting it" ;;
esac
aws_cli rds wait db-instance-available --db-instance-identifier "$DB_IDENTIFIER"

log "2/3 terraform apply -var-file=active.tfvars (NAT gateway, ECS tasks)"
tf_apply active.tfvars

log "3/3 waiting for ECS services to become stable: $ECS_SERVICES"
wait_ecs_stable
log "DEV resumed."
