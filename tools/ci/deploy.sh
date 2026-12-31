#!/usr/bin/env bash
# deploy.sh <staging|production> <deploy IMAGE@DIGEST [VERSION]|rollback|seed|reset>: the host downloads the image built by the pipeline; nothing is built there.
set -euo pipefail
case "$1" in
  staging) host=$STAGING_HOST known=$STAGING_KNOWN_HOSTS ;;
  production) host=$PROD_HOST known=$PROD_KNOWN_HOSTS ;;
  *) echo "unknown target $1" >&2; exit 2 ;;
esac
command -v ssh >/dev/null || { apt-get update -qq && apt-get install -qq -y --no-install-recommends openssh-client >/dev/null; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
(umask 077; printf '%s' "$DEPLOY_SSH_KEY_B64" | base64 -d >"$work/key")
if [ -f "$known" ]; then cp "$known" "$work/known_hosts"; else printf '%s\n' "$known" >"$work/known_hosts"; fi
ssh_host() { ssh -i "$work/key" -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$work/known_hosts" "$DEPLOY_USER@$host" "$@"; }
# Before every deploy the host receives the installer, the wrapper and the compose file from this commit.
if [ "$2" = deploy ]; then
  mkdir "$work/ca"
  [ -z "${CI_SERVER_TLS_CA_FILE:-}" ] || cp "$CI_SERVER_TLS_CA_FILE" "$work/ca/registry-ca.crt"
  tar -czf - app/deploy/prod app/db/postgres/schema.sql tools/ci/scope-deploy -C "$work/ca" . |
    ssh_host "d=\$(mktemp -d) && tar -xzf - -C \$d && sudo -n bash \$d/app/deploy/prod/install-host.sh \$d '$CI_REGISTRY_IMAGE' $1; rc=\$?; rm -rf \$d; exit \$rc"
fi
printf '%s %s\n' "$CI_REGISTRY_USER" "$CI_REGISTRY_PASSWORD" | ssh_host sudo -n /usr/local/sbin/scope-deploy "$2" "${3:-}" "${4:-}"
