#!/usr/bin/env bash
set -euo pipefail

container="${SCOPE_POSTGRES_CONTAINER:-scope-postgres}"
docker_bin="${SCOPE_DOCKER_BIN:-}"
if [[ -z "$docker_bin" ]]; then
  if command -v docker >/dev/null 2>&1; then docker_bin="$(command -v docker)"
  elif [[ -x "$HOME/.local/docker-bin/docker" ]]; then docker_bin="$HOME/.local/docker-bin/docker"
  else echo "docker CLI is not available" >&2; exit 127
  fi
fi
export DOCKER_HOST="${DOCKER_HOST:-unix://${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/docker.sock}"

args=("$@")
if [[ -n "${SCOPE_POSTGRES_HOST_PORT:-}" && -n "${SCOPE_POSTGRES_CONTAINER_PORT:-}" ]]; then
  for i in "${!args[@]}"; do
    args[$i]="${args[$i]//127.0.0.1:${SCOPE_POSTGRES_HOST_PORT}/127.0.0.1:${SCOPE_POSTGRES_CONTAINER_PORT}}"
  done
fi
((${#args[@]} > 0)) || { echo "pg_restore container wrapper requires an archive path" >&2; exit 2; }
last=$((${#args[@]} - 1))
artifact="${args[$last]}"
[[ -f "$artifact" ]] || { echo "archive not found: $artifact" >&2; exit 2; }
tmp="/tmp/scope-pg-restore-$$.dump"
args[$last]="$tmp"

cleanup() { "$docker_bin" exec "$container" rm -f "$tmp" >/dev/null 2>&1 || true; }
trap cleanup EXIT
"$docker_bin" cp "$artifact" "$container:$tmp" >/dev/null
"$docker_bin" exec "$container" pg_restore "${args[@]}"
