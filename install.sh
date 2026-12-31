#!/usr/bin/env bash
# One-command install on a Debian or Ubuntu host: sudo ./install.sh
# Private data lives in /projects/scope-private: reused when it is there, created from nothing when it is not.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run as root: sudo ./install.sh" >&2; exit 1; }
repo=$(cd "$(dirname "$0")" && pwd)
data=/projects/scope-private
image=scope:local
if running=$(docker inspect -f '{{.Config.Image}}' scope 2>/dev/null) && [ "$running" != "$image" ]; then
  echo "this host is managed by the pipeline (running $running); nothing changed" >&2
  exit 1
fi

"$repo/app/deploy/prod/install-host.sh" "$repo" "$image" production
lib=/usr/local/lib/scope-deploy
docker build -f "$repo/app/deploy/prod/Dockerfile" -t "$image" "$repo/app"
# First run only: the data directory starts with what the repository ships.
[ -n "$(ls -A "$data/data")" ] || docker run --rm -v "$data/data:/seed" "$image" cp -a /app/data/. /seed/
# First run only: an example profile to edit.
[ -f "$data/personal/config/profile.yml" ] || install -D -m 640 "$repo/app/config/profile.example.yml" "$data/personal/config/profile.yml"
files=(-f "$lib/compose.yaml")
[ -d "$data/tunnel" ] && files+=(-f "$lib/compose.tunnel.yaml")
SCOPE_IMAGE=$image docker compose -p scope --env-file "$data/.env" "${files[@]}" up -d --wait --wait-timeout 300

echo
echo "SCOPE is running: http://$(hostname -I | cut -d' ' -f1):8830  (MCP on port 8831, token SCOPE_MCP_TOKEN in $data/.env)"
