#!/usr/bin/env bash
# Local environment: dependencies (PostgreSQL, ElasticMQ) in Docker, the four services as Node processes.
#
#   scripts/local.sh up [--skip-install] [--fresh]   install, build, start containers, migrate, seed, start services
#   scripts/local.sh down [--containers]             stop the services (and the containers with --containers)
#   scripts/local.sh stop <service>                  stop one service (control|gateway|processor|coordinator)
#   scripts/local.sh start <service>                 start one stopped service from the current build
#   scripts/local.sh status                          services, containers, queue and DLQ depth
#   scripts/local.sh logs [control|gateway|processor|coordinator] follow the service logs
#
# `up` is safe to re-run: it stops running services first, migrations are forward-only and the seed is idempotent.
# --fresh recreates the containers, which empties the database (tmpfs) and the queues (in memory).
# Settings: scripts/local.env (local-only values; override any of them in the shell).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
# shellcheck source=local.env
source scripts/local.env

RUN_DIR="$REPO_ROOT/.local"
LOG_DIR="$RUN_DIR/logs"
PID_DIR="$RUN_DIR/pids"
SERVICES=(control gateway processor coordinator)

log() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }
die() { log "ERROR: $*" >&2; exit 1; }

entrypoint() {
  case "$1" in
    control) echo apps/charging-control/dist/main.js ;;
    gateway) echo apps/ocpp-gateway/dist/main.js ;;
    processor) echo apps/charging-event-processor/dist/main.js ;;
    coordinator) echo apps/comm-recon-coordinator/dist/main.js ;;
  esac
}

pid_of() { [[ -f "$PID_DIR/$1.pid" ]] && cat "$PID_DIR/$1.pid" || true; }
running() { local p; p="$(pid_of "$1")"; [[ -n "$p" ]] && kill -0 "$p" 2>/dev/null; }

valid_service() { [[ " ${SERVICES[*]} " == *" $1 "* ]] || die "unknown service '$1' (control|gateway|processor|coordinator)"; }

stop_services() { # $@ = services to stop (default: all, coordinator, processor and gateway before Control)
  local svc p waited
  local targets=("$@")
  ((${#targets[@]})) || targets=(coordinator processor gateway control)
  for svc in "${targets[@]}"; do
    if running "$svc"; then
      p="$(pid_of "$svc")"
      log "stopping $svc (pid $p)"
      kill -TERM "$p" 2>/dev/null || true
      waited=0
      while kill -0 "$p" 2>/dev/null && ((waited < 30)); do sleep 1; waited=$((waited + 1)); done
      kill -0 "$p" 2>/dev/null && { log "$svc did not stop in 30 s; killing"; kill -KILL "$p" 2>/dev/null || true; }
    fi
    rm -f "$PID_DIR/$svc.pid"
  done
}

start_service() { # $1 = service, $2.. = extra env assignments
  local svc="$1"; shift
  mkdir -p "$LOG_DIR" "$PID_DIR"
  : >"$LOG_DIR/$svc.log"
  env "$@" nohup node "$(entrypoint "$svc")" >>"$LOG_DIR/$svc.log" 2>&1 &
  echo $! >"$PID_DIR/$svc.pid"
  log "started $svc (pid $!, log .local/logs/$svc.log)"
}

wait_http() { # $1 = service, $2 = url
  local waited=0
  until curl -fsS -o /dev/null "$2" 2>/dev/null; do
    running "$1" || { tail -20 "$LOG_DIR/$1.log" >&2; die "$1 exited during startup (log above)"; }
    ((waited >= 30)) && die "$1 not ready at $2 after 30 s (see .local/logs/$1.log)"
    sleep 1; waited=$((waited + 1))
  done
  log "$1 ready ($2)"
}

queue_depth() { # $1 = queue url; prints visible/in-flight
  local xml
  xml="$(curl -fsS "$1?Action=GetQueueAttributes&AttributeName.1=ApproximateNumberOfMessages&AttributeName.2=ApproximateNumberOfMessagesNotVisible" 2>/dev/null)" || { echo "unreachable"; return; }
  local v i
  v="$(sed -n 's:.*<Name>ApproximateNumberOfMessages</Name>[[:space:]]*<Value>\([0-9]*\)</Value>.*:\1:p' <<<"$(tr -d '\n' <<<"$xml")")"
  i="$(sed -n 's:.*<Name>ApproximateNumberOfMessagesNotVisible</Name>[[:space:]]*<Value>\([0-9]*\)</Value>.*:\1:p' <<<"$(tr -d '\n' <<<"$xml")")"
  echo "visible=${v:-?} in-flight=${i:-?}"
}

compose_up() {
  if ! docker compose up -d --wait postgres elasticmq redis otel-collector; then
    die "containers did not start. If a port is taken (often by the compose project of another worktree), stop that project or set POSTGRES_HOST_PORT / ELASTICMQ_HOST_PORT / REDIS_HOST_PORT."
  fi
}

# The coordinator's role has no login after the migrations (migration 0009 creates it NOLOGIN). Give it the local one.
# Run as the container's admin user; ALTER ROLE is idempotent.
setup_coordinator_login() {
  docker compose exec -T postgres psql -U csms -d csms -v ON_ERROR_STOP=1 -q \
    -c "ALTER ROLE csms_coordinator LOGIN PASSWORD 'csms'" >/dev/null || die "could not give csms_coordinator a login"
}
# An ElasticMQ container started before the command-work queue existed does not have it (it reads elasticmq.conf at start).
# Recreating it is safe locally: queues are in memory.
ensure_command_queue() {
  curl -fsS -o /dev/null "$COMMAND_QUEUE_URL?Action=GetQueueAttributes&AttributeName.1=All" 2>/dev/null && return
  log "command-work queue missing in ElasticMQ (started from an older elasticmq.conf); recreating the container"
  docker compose up -d --force-recreate --wait elasticmq || die "could not recreate ElasticMQ"
  curl -fsS -o /dev/null "$COMMAND_QUEUE_URL?Action=GetQueueAttributes&AttributeName.1=All" 2>/dev/null || die "queue csms-local-command-work still missing at $COMMAND_QUEUE_URL"
}
launch() { # $1 = service; starts it and waits until it is ready
  case "$1" in
    control)
      start_service control PORT="$CONTROL_PORT"
      wait_http control "http://127.0.0.1:$CONTROL_PORT/readyz" ;;
    gateway)
      start_service gateway PORT="$GATEWAY_PORT"
      wait_http gateway "http://127.0.0.1:$GATEWAY_PORT/readyz" ;;
    processor)
      start_service processor
      sleep 3
      running processor || { tail -20 "$LOG_DIR/processor.log" >&2; die "processor exited during startup (log above)"; }
      grep -q 'event processor started' "$LOG_DIR/processor.log" || log "warning: processor has not logged 'event processor started' yet" ;;
    coordinator)
      start_service coordinator PORT="$COORDINATOR_PORT"
      wait_http coordinator "http://127.0.0.1:$COORDINATOR_PORT/readyz" ;;
  esac
}

cmd_up() {
  local install=true fresh=false
  for a in "$@"; do
    case "$a" in
      --skip-install) install=false ;;
      --fresh) fresh=true ;;
      *) die "unknown option for up: $a" ;;
    esac
  done
  command -v node >/dev/null || die "node not found"
  command -v docker >/dev/null || die "docker not found"
  command -v curl >/dev/null || die "curl not found"

  # Exported shell variables override scripts/local.env; show what is in effect so a stale export is visible.
  log "DATABASE_URL=$DATABASE_URL"
  log "INBOUND_QUEUE_URL=$INBOUND_QUEUE_URL  CONTROL_BASE_URL=$CONTROL_BASE_URL"
  log "COMMAND_QUEUE_URL=$COMMAND_QUEUE_URL  COORDINATOR_DATABASE_URL=$COORDINATOR_DATABASE_URL"
  stop_services
  if $install; then log "npm ci"; npm ci --no-audit --no-fund; fi
  log "build"; npm run build
  if $fresh; then log "recreating containers (empty database and queues)"; docker compose rm -sf postgres elasticmq redis otel-collector; fi
  log "starting PostgreSQL, ElasticMQ, Redis and the OpenTelemetry collector"; compose_up
  ensure_command_queue
  log "migrations"; node apps/charging-control/dist/migrate.js
  log "coordinator database login"; setup_coordinator_login
  log "seed (demo stations, drivers, tags)"; SEED_ENVIRONMENT=local node apps/charging-control/dist/seed.js

  launch control
  launch gateway
  launch processor
  launch coordinator

  cat <<EOF

Local environment is up.
  Operator API   http://127.0.0.1:$CONTROL_PORT/api/v1   (Authorization: Bearer $OPERATOR_API_TOKEN)
  OCPP 1.6J      ws://127.0.0.1:$GATEWAY_PORT/ocpp/<stationId>   (subprotocol ocpp1.6, Basic auth)
  OCPP 2.0.1     ws://127.0.0.1:$GATEWAY_PORT/ocpp/<stationId>   (subprotocol ocpp2.0.1, Basic auth)
  Demo stations  DEMO-001..003 / password demo-<stationId>      Demo tags DEMOTAG001 (Accepted), 002, 003 (Invalid)
  Queue          $INBOUND_QUEUE_URL (DLQ: csms-local-inbound-dlq)
  Command queue  $COMMAND_QUEUE_URL (DLQ: csms-local-command-work-dlq); coordinator health http://127.0.0.1:$COORDINATOR_PORT/readyz
  Telemetry      docker compose logs -f otel-collector   (spans and metrics from the four services)
  Logs           npm run local:logs [-- control|gateway|processor|coordinator]
  Status / stop  npm run local:status   /   npm run local:down
EOF
}

cmd_stop() {
  [[ $# -eq 1 ]] || die "usage: scripts/local.sh stop <control|gateway|processor|coordinator>"
  valid_service "$1"
  running "$1" || { log "$1 is not running"; return; }
  stop_services "$1"
}

cmd_start() {
  [[ $# -eq 1 ]] || die "usage: scripts/local.sh start <control|gateway|processor|coordinator>"
  valid_service "$1"
  running "$1" && { log "$1 is already running (pid $(pid_of "$1"))"; return; }
  [[ -f "$(entrypoint "$1")" ]] || die "$(entrypoint "$1") not built; run scripts/local.sh up first"
  launch "$1"
}

cmd_down() {
  stop_services
  if [[ "${1:-}" == "--containers" ]]; then log "stopping containers"; docker compose stop postgres elasticmq redis otel-collector; fi
}

cmd_status() {
  local svc
  for svc in "${SERVICES[@]}"; do
    if running "$svc"; then echo "$svc: running (pid $(pid_of "$svc"))"; else echo "$svc: stopped"; fi
  done
  docker compose ps postgres elasticmq redis otel-collector --format '{{.Service}}: {{.State}} {{.Status}}' 2>/dev/null || true
  echo "inbound queue: $(queue_depth "$INBOUND_QUEUE_URL")"
  echo "inbound DLQ:   $(queue_depth "$INBOUND_DLQ_URL")"
  echo "command queue: $(queue_depth "$COMMAND_QUEUE_URL")"
  echo "command DLQ:   $(queue_depth "$COMMAND_DLQ_URL")"
}

cmd_logs() {
  local files=()
  if [[ $# -gt 0 ]]; then files=("$LOG_DIR/$1.log"); else for s in "${SERVICES[@]}"; do files+=("$LOG_DIR/$s.log"); done; fi
  for f in "${files[@]}"; do [[ -f "$f" ]] || die "no log $f (run up first)"; done
  tail -n 50 -F "${files[@]}"
}

case "${1:-}" in
  up) shift; cmd_up "$@" ;;
  down) shift; cmd_down "$@" ;;
  stop) shift; cmd_stop "$@" ;;
  start) shift; cmd_start "$@" ;;
  status) cmd_status ;;
  logs) shift; cmd_logs "$@" ;;
  *) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
