#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."

if [[ -z "${SCOPE_TEST_DATABASE_URL:-}" ]]; then
  echo "SCOPE_TEST_DATABASE_URL is required for local CI validation; operational SCOPE_DATABASE_URL is never a test fallback" >&2
  exit 2
fi
unset SCOPE_DATABASE_URL # STD-0004: test commands must never inherit the operational target.

npm run lint
npm run typecheck
npm run test:prerequisites
npm run test:browser
for i in 1 2 3 4 5 6; do
  node tests/run-suites.ts --shard "$i/6"
done
node --test --import tsx tests/postgres-integration.test.ts
npm run test:web
npm run test:visual
