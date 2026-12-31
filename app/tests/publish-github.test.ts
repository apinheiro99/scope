// tests/publish-github.test.ts — GitHub receives one commit with the released tree and nothing of the GitLab history (tools/ci/publish-github.sh).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';

const SCRIPT = resolve(import.meta.dirname, '../../tools/ci/publish-github.sh');
const box = mkdtempSync(join(tmpdir(), 'scope-publish-'));
after(() => rmSync(box, { recursive: true, force: true }));

const work = join(box, 'work');
const github = join(box, 'github.git');
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function release(tag: string, content: string): string {
  writeFileSync(join(work, 'file.txt'), content);
  git(work, 'add', '.');
  git(work, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', `internal ${content}`);
  const sha = git(work, 'rev-parse', 'HEAD');
  git(work, 'push', '-q', 'origin', 'HEAD:main', `HEAD:refs/tags/${tag}`);
  return sha;
}
const publish = (tag: string, sha: string) => execFileSync('bash', [SCRIPT], {
  cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, CI_SERVER_TLS_CA_FILE: '', GITHUB_SSH_KEY_B64: 'bm9uZQ==', GITHUB_REPOSITORY: github, RELEASE_TAG: tag, CI_COMMIT_SHA: sha },
});

git(box, 'init', '-q', '--bare', 'gitlab.git');
git(box, 'init', '-q', '--bare', 'github.git');
git(box, 'init', '-q', 'work');
git(work, 'remote', 'add', 'origin', join(box, 'gitlab.git'));

test('each release replaces the only commit and the only tag on GitHub', () => {
  release('v2026.12.000001', 'leaked');
  const first = release('v2026.12.000002', 'one');
  publish('v2026.12.000002', first);
  const second = release('v2026.12.000003', 'two');
  publish('v2026.12.000003', second);

  assert.equal(git(github, 'rev-list', '--all', '--count'), '1');
  assert.equal(git(github, 'tag'), 'v2026.12.000003');
  assert.equal(git(github, 'show', 'main:file.txt'), 'two');
  assert.equal(git(github, 'rev-parse', 'main^{tree}'), git(work, 'rev-parse', `${second}^{tree}`));
  assert.doesNotMatch(git(github, 'log', '--all', '--format=%B%an%ae'), /internal|t@example/);
});

test('a tag that is not the tested commit is refused', () => {
  const sha = release('v2026.12.000004', 'three');
  assert.throws(() => publish('v2026.12.000003', sha));
  assert.equal(git(github, 'show', 'main:file.txt'), 'two');
});
