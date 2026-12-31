#!/usr/bin/env bash
# Run as root by the deploy job before every deploy: makes a new host ready and keeps an existing one up to date. Safe to repeat.
#   install-host.sh <unpacked repository> <registry image> <staging|production>
# /projects/scope-private is the only thing to back up: a host restored from a copy of it keeps its settings, secrets and data.
set -euo pipefail
src=$1 image=$2 environment=$3
data=/projects/scope-private

if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq && apt-get install -qq -y ca-certificates curl >&2
  install -d -m 755 /etc/apt/keyrings
  . /etc/os-release
  curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/docker.asc
  echo "deb [signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$ID $VERSION_CODENAME stable" >/etc/apt/sources.list.d/docker.list
  apt-get update -qq
  apt-get install -qq -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >&2
fi

# A registry behind an internal CA: Docker trusts the CA sent by the deploy job.
if [ -f "$src/registry-ca.crt" ]; then
  install -D -m 644 "$src/registry-ca.crt" "/etc/docker/certs.d/${image%%/*}/ca.crt"
fi

install -D -m 644 "$src/app/deploy/prod/compose.yaml" /usr/local/lib/scope-deploy/compose.yaml
install -m 644 "$src/app/deploy/prod/compose.tunnel.yaml" /usr/local/lib/scope-deploy/compose.tunnel.yaml
install -m 644 "$src/app/db/postgres/schema.sql" /usr/local/lib/scope-deploy/schema.sql
install -m 644 "$src/app/deploy/prod/chrome-seccomp.json" /usr/local/lib/scope-deploy/chrome-seccomp.json
install -m 755 "$src/tools/ci/scope-deploy" /usr/local/sbin/scope-deploy

# The deploy account already has its own rule; the project adds none.
rm -f /etc/sudoers.d/scope-deploy
install -d -m 750 "$data" "$data"/{output,reports,logs,secrets,backups,personal}
# The app refuses a master key whose folder is open to others.
install -d -m 700 "$data/data"
# The panel browser's sign-ins. Deliberately outside $data: never part of a copy of it.
install -d -m 700 "$data-browser"
# Sign-ins of Claude Code and Codex.
install -d -m 700 "$data"/agents "$data"/agents/{claude,codex}
# The database image runs as uid 999 and must own the folder it mounts.
install -d -m 700 -o 999 -g 999 "$data/postgres"
if [ ! -f "$data/.env" ]; then
  rand() { od -An -N24 -tx1 /dev/urandom | tr -d ' \n'; }
  seed=$(rand)
  (umask 077; printf '%s=%s\n' POSTGRES_PASSWORD "$seed" SCOPE_DATABASE_URL "postgresql://scope:$seed@postgres:5432/scope" \
    SCOPE_MCP_TOKEN "$(rand)" SCOPE_WEB_HOSTS "$(hostname -f),$(hostname -I | cut -d' ' -f1),$(hostname)" >"$data/.env")
fi
# scope-deploy seeds and resets only a host that says it is staging.
echo "$environment" >"$data/environment"
