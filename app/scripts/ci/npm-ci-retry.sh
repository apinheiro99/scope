#!/usr/bin/env bash
set -euo pipefail

workdir="${1:-.}"
cache_dir="${2:-../.npm}"

for attempt in 1 2 3; do
  if (cd "$workdir" && npm ci --ignore-scripts --cache "$cache_dir" --prefer-offline --no-audit --no-fund); then
    exit 0
  fi
  if [ "$attempt" -eq 3 ]; then
    echo "npm ci failed after 3 attempts" >&2
    exit 1
  fi
  rm -rf "$workdir/node_modules"
  sleep 5
done
