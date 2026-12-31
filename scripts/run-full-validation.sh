#!/usr/bin/env bash
set -uo pipefail

# Runs the complete SCOPE validation, one command at a time, never stopping at the
# first failure, and writes a timestamped result bundle under /scope/temp/.
#
# Usage:  /scope/scripts/run-full-validation.sh [RESULT_DIR]
#
# Commands (same as the canonical `npm run test:all` plus both typechecks):
#   typecheck-app   app:      npm run typecheck
#   typecheck-web   app/web:  npm run typecheck
#   test-core       app:      npm run test:core
#   test-web        app:      npm run test:web
#   test-visual     app:      npm run test:visual
#
# Bundle: RESULT_DIR/summary.txt (one PASS/FAIL line per command, exit codes, head commit,
# durations) plus one raw <name>.log per command. Exit code: 0 if all passed, else 1.
# The runner itself performs no fixes, no push and no live processing. Test isolation
# defects are possible (see Issue #830): review the generated logs and the REP-0020
# leak count in summary.txt.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"
APP_DIR="$REPO_DIR/app"
STAMP="$(date +%Y%m%d-%H%M%S)"
RESULT_DIR="${1:-$REPO_DIR/temp/full-validation-$STAMP}"

mkdir -p "$RESULT_DIR"
SUMMARY="$RESULT_DIR/summary.txt"

{
  echo "SCOPE full validation"
  echo "started:  $(date -Iseconds)"
  echo "commit:   $(git -C "$REPO_DIR" rev-parse HEAD) ($(git -C "$REPO_DIR" rev-parse --short HEAD))"
  echo "branch:   $(git -C "$REPO_DIR" branch --show-current)"
  if [ -n "$(git -C "$REPO_DIR" status --porcelain)" ]; then echo "dirty:    yes"; else echo "dirty:    no"; fi
  echo "bundle:   $RESULT_DIR"
  echo
} > "$SUMMARY"

FAILED=0

run() {
  local name="$1" dir="$2"; shift 2
  local start end code
  echo ">> $name ($*)"
  start=$(date +%s)
  (cd "$dir" && "$@") > "$RESULT_DIR/$name.log" 2>&1
  code=$?
  end=$(date +%s)
  echo "exit=$code" >> "$RESULT_DIR/$name.log"
  if [ "$code" -eq 0 ]; then
    printf 'PASS  %-15s exit=%s  %ss  (cd %s && %s)\n' "$name" "$code" "$((end - start))" "${dir#"$REPO_DIR"/}" "$*" >> "$SUMMARY"
  else
    printf 'FAIL  %-15s exit=%s  %ss  (cd %s && %s)\n' "$name" "$code" "$((end - start))" "${dir#"$REPO_DIR"/}" "$*" >> "$SUMMARY"
    FAILED=1
  fi
}

run typecheck-app "$APP_DIR"     npm run typecheck
run typecheck-web "$APP_DIR/web" npm run typecheck
run test-core     "$APP_DIR"     npm run test:core
run test-web      "$APP_DIR"     npm run test:web
run test-visual   "$APP_DIR"     npm run test:visual

LEAKS="$(grep -c 'modified the operational' "$RESULT_DIR/test-core.log" 2>/dev/null)"

{
  echo
  echo "finished: $(date -Iseconds)"
  echo "REP-0020 DB-leak lines in test-core.log: ${LEAKS:-0}"
  [ "$FAILED" -eq 0 ] && echo "RESULT: ALL PASSED" || echo "RESULT: FAILURES (see per-command logs)"
} >> "$SUMMARY"

cat "$SUMMARY"
exit "$FAILED"
