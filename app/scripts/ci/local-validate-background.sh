#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
# GitLab runs node:24-bookworm. systemd --user does not inherit the interactive NVM PATH, so select Node 24 explicitly.
NODE24_BIN="${SCOPE_LOCAL_NODE24_BIN:-$(find "$HOME/.nvm/versions/node" -mindepth 1 -maxdepth 1 -type d -name 'v24.*' 2>/dev/null | sort -V | tail -1)/bin}"
if [[ ! -x "$NODE24_BIN/node" ]]; then
  echo "ERROR: local Node 24 runtime not found" >&2
  exit 2
fi
export PATH="$NODE24_BIN:$PATH"
[[ "$(node -p 'process.versions.node.split(`.`)[0]')" == "24" ]] || { echo "ERROR: local validator must run Node 24" >&2; exit 2; }
# User-local CI prerequisites mirror the GitLab image without requiring root on the DEV host.
LOCAL_CI_ROOT="$HOME/.cache/scope-local-ci/root"
if [[ -d "$LOCAL_CI_ROOT/usr/bin" ]]; then
  export PATH="$LOCAL_CI_ROOT/usr/bin:$PATH"
  export LD_LIBRARY_PATH="$LOCAL_CI_ROOT/usr/lib/x86_64-linux-gnu:${LD_LIBRARY_PATH:-}"
fi
STAMP="${1:-$(date +%Y%m%d-%H%M%S)}"
OUT="$ROOT/temp/local-ci-validation/$STAMP"
mkdir -p "$OUT"
LOG="$OUT/validate.log"
STATUS="$OUT/status"
SUMMARY="$OUT/summary.txt"

exec > >(tee -a "$LOG") 2>&1

echo "START $(date -Is)"
echo "ROOT=$ROOT"
echo "SHA=$(git rev-parse HEAD)"

if [[ -f "$HOME/.config/scope-postgres/env" ]]; then
  set -a
  # shellcheck disable=SC1090
  . "$HOME/.config/scope-postgres/env"
  set +a
fi

# STD-0004: local full validation owns a disposable PostgreSQL server, not merely
# another database/schema on the operational postmaster. A backend crash in tests
# must have zero blast radius on live SCOPE services.
docker_bin="${SCOPE_DOCKER_BIN:-}"
if [[ -z "$docker_bin" ]]; then
  if command -v docker >/dev/null 2>&1; then docker_bin="$(command -v docker)"
  elif [[ -x "$HOME/.local/docker-bin/docker" ]]; then docker_bin="$HOME/.local/docker-bin/docker"
  else
    echo "ERROR: Docker CLI is required for isolated local PostgreSQL validation"
    echo 2 > "$STATUS"
    exit 2
  fi
fi
export DOCKER_HOST="${DOCKER_HOST:-unix://${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/docker.sock}"
test_pg_container="scope-ci-postgres-${STAMP//[^A-Za-z0-9_.-]/-}-$$"
test_pg_image="${SCOPE_TEST_POSTGRES_IMAGE:-${SCOPE_POSTGRES_IMAGE:-pgvector/pgvector:0.8.7-pg19}}"
cleanup_test_postgres() {
  "$docker_bin" inspect "$test_pg_container" >"$OUT/test-postgres-inspect.json" 2>/dev/null || true
  "$docker_bin" logs "$test_pg_container" >"$OUT/test-postgres.log" 2>&1 || true
  "$docker_bin" rm -f "$test_pg_container" >/dev/null 2>&1 || true
}
trap cleanup_test_postgres EXIT INT TERM
"$docker_bin" run -d \
  --name "$test_pg_container" \
  --shm-size "${SCOPE_TEST_POSTGRES_SHM_SIZE:-512m}" \
  -e POSTGRES_DB=scope_test \
  -e POSTGRES_USER=scope_test \
  -e POSTGRES_HOST_AUTH_METHOD=trust \
  -P \
  "$test_pg_image" >/dev/null
test_pg_port="$("$docker_bin" port "$test_pg_container" 5432/tcp | awk -F: 'NR==1{print $NF}')"
[[ "$test_pg_port" =~ ^[0-9]+$ ]] || { echo "ERROR: failed to resolve disposable PostgreSQL port"; exit 2; }
for _ in $(seq 1 60); do
  # The official image runs a temporary PostgreSQL during initdb. pg_isready may
  # briefly succeed there before the entrypoint intentionally shuts it down.
  # Only PID 1 == postgres proves the final server has replaced the entrypoint.
  pg_pid1="$("$docker_bin" exec "$test_pg_container" sh -c 'cat /proc/1/comm' 2>/dev/null || true)"
  if [[ "$pg_pid1" == "postgres" ]] && "$docker_bin" exec "$test_pg_container" pg_isready -U scope_test -d scope_test >/dev/null 2>&1; then break; fi
  sleep 1
done
[[ "$("$docker_bin" exec "$test_pg_container" sh -c 'cat /proc/1/comm' 2>/dev/null || true)" == "postgres" ]] || { echo "ERROR: disposable PostgreSQL never reached final PID-1 server"; exit 2; }
"$docker_bin" exec "$test_pg_container" pg_isready -U scope_test -d scope_test >/dev/null
export SCOPE_TEST_DATABASE_URL="postgresql://scope_test@127.0.0.1:${test_pg_port}/scope_test"
# Backup/restore wrappers execute PostgreSQL client tools inside this same test
# container. Host-side URLs use the ephemeral published port; inside the
# container localhost is always 5432, so the dump wrapper rewrites that one
# exact host-port pair when these opt-in variables are present.
export SCOPE_POSTGRES_CONTAINER="$test_pg_container"
export SCOPE_POSTGRES_HOST_PORT="$test_pg_port"
export SCOPE_POSTGRES_CONTAINER_PORT=5432
unset SCOPE_DATABASE_URL # STD-0004: test commands must never inherit the operational target.
echo "TEST_POSTGRES_CONTAINER=$test_pg_container"
echo "TEST_POSTGRES_IMAGE=$test_pg_image"
echo "TEST_POSTGRES_PORT=$test_pg_port"

run_step() {
  local name="$1"; shift
  echo "===== $name START $(date -Is) ====="
  if "$@"; then
    echo "===== $name PASS $(date -Is) ====="
    echo "$name PASS" >> "$SUMMARY"
  else
    local rc=$?
    echo "===== $name FAIL rc=$rc $(date -Is) ====="
    echo "$name FAIL rc=$rc" >> "$SUMMARY"
    echo "$rc" > "$STATUS"
    exit "$rc"
  fi
}

run_step lint npm run lint
run_step typecheck npm run typecheck
run_step prerequisites npm run test:prerequisites
run_step browser npm run test:browser
for i in 1 2 3 4 5 6; do
  run_step "core-$i-of-6" node tests/run-suites.ts --shard "$i/6"
done
run_step postgres-integration node --test --import tsx tests/postgres-integration.test.ts
run_step web npm run test:web
run_step visual npm run test:visual

echo 0 > "$STATUS"
echo "END PASS $(date -Is)"
