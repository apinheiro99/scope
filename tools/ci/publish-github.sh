#!/usr/bin/env bash
# Publishes the released tree to GitHub as ONE commit without parents: the history stays in GitLab, so nothing that was ever
# committed there can leak. Each release replaces the previous snapshot and its tag. The deploy key and the repository
# address come from protected CI/CD variables; nothing secret is tracked here.
set -euo pipefail
[ -z "${CI_SERVER_TLS_CA_FILE:-}" ] || export GIT_SSL_CAINFO="$CI_SERVER_TLS_CA_FILE"
: "${GITHUB_SSH_KEY_B64:?}" "${GITHUB_REPOSITORY:?}"
tag=${RELEASE_TAG:?release tag required}
repository=$GITHUB_REPOSITORY
key=$(mktemp)
trap 'rm -f "$key"' EXIT
echo "$GITHUB_SSH_KEY_B64" | base64 -d > "$key"
git fetch --no-tags origin "refs/tags/$tag:refs/tags/$tag"
test "$(git rev-parse "refs/tags/$tag^{commit}")" = "$CI_COMMIT_SHA" || { echo "$tag is not the tested commit" >&2; exit 1; }
chmod 600 "$key"
export GIT_SSH_COMMAND="ssh -i '$key' -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$(dirname "$0")/github-known-hosts -o GlobalKnownHostsFile=/dev/null"
export GIT_AUTHOR_NAME="SCOPE release" GIT_AUTHOR_EMAIL=release@example.com
export GIT_COMMITTER_NAME=$GIT_AUTHOR_NAME GIT_COMMITTER_EMAIL=$GIT_AUTHOR_EMAIL
snapshot=$(git commit-tree "$CI_COMMIT_SHA^{tree}" -m "SCOPE $tag")
# Older release tags would keep older snapshots alive on GitHub.
mapfile -t old < <(git ls-remote --tags --refs "$repository" 'v[0-9]*' | sed 's|.*\trefs/tags/|:refs/tags/|' | grep -vx ":refs/tags/$tag" || true)
git push --atomic --force "$repository" "$snapshot:refs/heads/main" "$snapshot:refs/tags/$tag" "${old[@]}"
echo "published $tag to GitHub"
