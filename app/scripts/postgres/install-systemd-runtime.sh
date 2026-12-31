#!/usr/bin/env bash
set -euo pipefail

USER_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_SOURCE="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/deploy/postgres/scope-postgres.service"
UNITS=(
  scope-observability-api
  scope-onboarding
  scope-gmail-intake
  scope-scan
  scope-rank
  scope-discovery
  scope-mcp
  scope-web
)

mkdir -p "$USER_DIR"
install -m 0644 "$UNIT_SOURCE" "$USER_DIR/scope-postgres.service"
for unit in "${UNITS[@]}"; do
  dropin="$USER_DIR/${unit}.service.d"
  mkdir -p "$dropin"
  rm -f "$dropin/postgres-rehearsal.conf"
  # Wants, not Requires: a failed database start must not fail the worker's start job; Restart=always retries it.
  cat > "$dropin/postgres.conf" <<'DROPIN'
[Unit]
Wants=scope-postgres.service
After=scope-postgres.service

[Service]
EnvironmentFile=%h/.config/scope-postgres/env
DROPIN
done

systemctl --user daemon-reload
systemctl --user enable scope-postgres.service
printf 'installed PostgreSQL runtime ordering for %d SCOPE services\n' "${#UNITS[@]}"
