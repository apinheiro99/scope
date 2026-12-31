#!/usr/bin/env bash
# Gate of the browser tests: the exact build is up on staging and its pages and API answer.
set -euo pipefail
base="http://$STAGING_HOST:8830"
curl -fsS --retry 30 --retry-delay 2 --retry-all-errors "$base/api/observability/health" >/dev/null
[ "$(curl -fsS "$base/build.txt")" = "$1" ] || { echo "staging does not run $1" >&2; exit 1; }
curl -fsS -o /dev/null "$base/"
# A browser write through the web proxy passes the origin guard (plain HTTP sends no Sec-Fetch-Site).
status=$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -H "Origin: $base" -d '{}' "$base/api/observability/integrations/gmail/oauth/start")
[ "$status" != 403 ] || { echo "staging refuses writes from its own pages" >&2; exit 1; }
echo "staging ok: $1"
