#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
COMPOSE="$ROOT/deploy/postgres/compose.yml"
CONFIG_DIR="${SCOPE_POSTGRES_CONFIG_DIR:-$HOME/.config/scope-postgres}"
ENV_FILE="${SCOPE_POSTGRES_ENV_FILE:-$CONFIG_DIR/env}"
ACTION="${1:-status}"

compose() {
  if docker compose version >/dev/null 2>&1; then
    docker compose --env-file "$ENV_FILE" -f "$COMPOSE" "$@"
  elif command -v docker-compose >/dev/null 2>&1; then
    docker-compose --env-file "$ENV_FILE" -f "$COMPOSE" "$@"
  else
    echo "docker compose is not available" >&2
    exit 2
  fi
}

ensure_env_key() {
  local key="$1" value="$2"
  grep -q "^${key}=" "$ENV_FILE" 2>/dev/null || printf '%s=%s\n' "$key" "$value" >> "$ENV_FILE"
}

init_env() {
  mkdir -p "$CONFIG_DIR"
  chmod 700 "$CONFIG_DIR"
  if [[ ! -f "$ENV_FILE" ]]; then
    local password
    if command -v openssl >/dev/null 2>&1; then password="$(openssl rand -hex 32)"; else password="$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')"; fi
    local db="${POSTGRES_DB:-scope}" user="${POSTGRES_USER:-scope}" port="${SCOPE_POSTGRES_PORT:-5432}"
    umask 077
    cat > "$ENV_FILE" <<ENV
POSTGRES_DB=$db
POSTGRES_USER=$user
POSTGRES_PASSWORD=$password
SCOPE_POSTGRES_PORT=$port
SCOPE_POSTGRES_IMAGE=${SCOPE_POSTGRES_IMAGE:-pgvector/pgvector:0.8.7-pg19}
SCOPE_POSTGRES_CONTAINER=${SCOPE_POSTGRES_CONTAINER:-scope-postgres}
SCOPE_POSTGRES_VOLUME=${SCOPE_POSTGRES_VOLUME:-scope_postgres_data}
SCOPE_DATABASE_URL=postgresql://$user:$password@127.0.0.1:$port/$db
ENV
    echo "created $ENV_FILE (mode 600; secret not printed)"
  fi
  ensure_env_key SCOPE_PG_DUMP_BIN "$ROOT/scripts/postgres/pg_dump-container.sh"
  ensure_env_key SCOPE_PG_RESTORE_BIN "$ROOT/scripts/postgres/pg_restore-container.sh"
  chmod 600 "$ENV_FILE"
}

case "$ACTION" in
  init)
    init_env
    ;;
  up)
    init_env
    compose up -d
    ;;
  health)
    init_env
    compose ps
    container="$(awk -F= '$1=="SCOPE_POSTGRES_CONTAINER"{print $2}' "$ENV_FILE")"
    [[ "$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$container")" == "healthy" ]]
    echo "PostgreSQL healthy"
    ;;
  wait)
    init_env
    container="$(awk -F= '$1=="SCOPE_POSTGRES_CONTAINER"{print $2}' "$ENV_FILE")"
    # Crash recovery after a host reboot on slow storage takes minutes; keep below TimeoutStartSec in the unit.
    deadline=$((SECONDS + ${SCOPE_POSTGRES_WAIT_SECONDS:-600}))
    while (( SECONDS < deadline )); do
      if [[ "$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$container" 2>/dev/null || true)" == "healthy" ]]; then
        echo "PostgreSQL healthy"
        exit 0
      fi
      sleep 2
    done
    echo "PostgreSQL did not become healthy before timeout" >&2
    exit 1
    ;;
  down)
    init_env
    compose down
    ;;
  status)
    if [[ ! -f "$ENV_FILE" ]]; then echo "not initialized: $ENV_FILE"; exit 1; fi
    compose ps
    ;;
  *)
    echo "usage: $0 {init|up|health|wait|status|down}" >&2
    exit 2
    ;;
esac
