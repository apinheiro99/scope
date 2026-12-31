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

tmp="/tmp/scope-pg-dump-$$.dump"
artifact=""
args=()
cleanup() { "$docker_bin" exec "$container" rm -f "$tmp" >/dev/null 2>&1 || true; }
trap cleanup EXIT

for arg in "$@"; do
  case "$arg" in
    --file=*)
      artifact="${arg#--file=}"
      args+=("--file=$tmp")
      ;;
    *)
      if [[ -n "${SCOPE_POSTGRES_HOST_PORT:-}" && -n "${SCOPE_POSTGRES_CONTAINER_PORT:-}" ]]; then
        arg="${arg//127.0.0.1:${SCOPE_POSTGRES_HOST_PORT}/127.0.0.1:${SCOPE_POSTGRES_CONTAINER_PORT}}"
      fi
      args+=("$arg")
      ;;
  esac
done

[[ -n "$artifact" ]] || { echo "pg_dump container wrapper requires --file=..." >&2; exit 2; }
"$docker_bin" exec "$container" pg_dump "${args[@]}"
mkdir -p "$(dirname "$artifact")"
"$docker_bin" cp "$container:$tmp" "$artifact" >/dev/null
