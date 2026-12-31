// tests/scope-deploy.test.ts — the deploy transaction of a host (tools/ci/scope-deploy) against a recorded `docker`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';

const SCRIPT = resolve(import.meta.dirname, '../../tools/ci/scope-deploy');
const image = (digit: string) => `registry.example.com/scope/scope@sha256:${digit.repeat(64)}`;
const boxes: string[] = [];
after(() => boxes.forEach((box) => rmSync(box, { recursive: true, force: true })));

/** A host directory and a `docker` that writes down its calls; `up` of the image FAIL_IMAGE fails, `ps` lists `legacy`.
 * DATABASE is what `ps` answers for the database container by name (empty: it does not exist); FAIL_DUMP fails pg_dump. */
function host(files: Record<string, string>, legacy: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'scope-deploy-'));
  boxes.push(root);
  for (const [name, content] of Object.entries({ '.env': '', 'data/.gitkeep': '', 'backups/.gitkeep': '', 'postgres/file': '', ...files })) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'docker'), `#!/bin/bash
echo "$*" >>"${root}/calls"
echo "$TZ" >>"${root}/zones"
[ "$1" = login ] && cat >/dev/null # takes the password, or the writer may die of SIGPIPE
if [ "$1" = ps ]; then
  if [[ "$*" == *"name=^scope-postgres$"* ]]; then printf '%s' "$DATABASE"; else printf '%s' '${legacy.map((line) => `${line}\n`).join('')}'; fi
fi
[[ "$*" == *pg_dump* && -n "$FAIL_DUMP" ]] && exit 1
[[ "$*" == *" up -d --wait --wait-timeout"* && "$SCOPE_IMAGE" == "$FAIL_IMAGE" ]] && exit 1
exit 0
`, { mode: 0o755 });
  const run = (args: string[], failImage = '', docker: { DATABASE?: string; FAIL_DUMP?: string; SCOPE_LOCALTIME?: string } = {}) => {
    rmSync(join(root, 'calls'), { force: true });
    const result = spawnSync('bash', [SCRIPT, ...args], {
      input: 'user pass\n', encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SCOPE_ROOT: root, SCOPE_DEPLOY_LIB: root, FAIL_IMAGE: failImage, DATABASE: 'scope-postgres', FAIL_DUMP: '', ...docker },
    });
    const calls = existsSync(join(root, 'calls')) ? readFileSync(join(root, 'calls'), 'utf8').trim().split('\n') : [];
    return { status: result.status, stderr: result.stderr, calls };
  };
  const state = (name: string) => (existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8').trim() : null);
  return { root, run, state };
}
const OWNER = { 'personal/config/profile.yml': 'candidate: {}' };
const LEGACY = ['scope web', 'scope-api api', 'scope-rank rank', 'scope-postgres postgres', 'scope-tunnel scope-tunnel'];

test('a deploy backs up, migrates before it starts the new version, and remembers the previous one', () => {
  const { run, state } = host({ ...OWNER, environment: 'production', 'current-image': image('a'), 'current-version': 'v2026.12.000001' });
  const { status, stderr, calls } = run(['deploy', image('b'), 'v2026.12.000002']);
  assert.equal(status, 0, stderr);
  const at = (text: string) => calls.findIndex((call) => call.includes(text));
  assert.ok(at('pg_dump') >= 0 && at('pg_dump') < at('migrate-database') && at('migrate-database') < at('--wait-timeout'), calls.join('\n'));
  assert.deepEqual([state('current-image'), state('previous-image')], [image('b'), image('a')]);
  assert.equal(run(['rollback']).status, 0);
  assert.deepEqual([state('current-image'), state('current-version')], [image('a'), 'v2026.12.000001']);
});

test('the containers run on the time zone of the host, which the schedules are written in', () => {
  const { root, run, state } = host({ ...OWNER, environment: 'production', 'zoneinfo/America/New_York': '' });
  symlinkSync(join(root, 'zoneinfo/America/New_York'), join(root, 'localtime'));
  const { status, stderr } = run(['deploy', image('b')], '', { SCOPE_LOCALTIME: join(root, 'localtime') });
  assert.equal(status, 0, stderr);
  assert.ok(state('zones')!.split('\n').includes('America/New_York'), state('zones')!);
  const compose = readFileSync(resolve(import.meta.dirname, '../deploy/prod/compose.yaml'), 'utf8');
  assert.match(compose, /^ {6}TZ: \$\{TZ:-\}$/m, 'compose hands the zone to the container');
});

test('a host whose database container was removed is deployed without a dump', () => {
  const { run, state } = host({ ...OWNER, environment: 'production', 'current-image': image('a'), 'current-version': '' });
  const { status, stderr, calls } = run(['deploy', image('b')], '', { DATABASE: '' });
  assert.equal(status, 0, stderr);
  assert.ok(!calls.some((call) => call.includes('pg_dump')), calls.join('\n'));
  assert.equal(state('backups/before-deploy.dump'), null);
  assert.equal(state('current-image'), image('b'));
});

test('a dump that fails on an existing database stops the deploy before anything changes', () => {
  const { run, state } = host({ ...OWNER, environment: 'production', 'current-image': image('a'), 'current-version': '' });
  const { status, calls } = run(['deploy', image('b')], '', { FAIL_DUMP: '1' });
  assert.notEqual(status, 0);
  assert.ok(!calls.some((call) => call.includes('migrate-database') || call.includes('--wait')), calls.join('\n'));
  assert.equal(state('current-image'), image('a'));
});

test('a failed deploy brings the previous version back', () => {
  const { run, state } = host({ ...OWNER, environment: 'production', 'current-image': image('a'), 'current-version': '' });
  const { status, calls } = run(['deploy', image('b')], image('b'));
  assert.equal(status, 1);
  assert.equal(calls.filter((call) => call.includes('--wait-timeout')).length, 2);
  assert.equal(state('current-image'), image('a'));
});

test('the containers of the former architecture are parked, not removed, and come back when the deploy fails', () => {
  const files = { ...OWNER, environment: 'production', 'current-image': 'registry.example.com/scope/scope:old' };
  const good = host(files, LEGACY);
  const parked = good.run(['deploy', image('b')]);
  assert.equal(parked.status, 0, parked.stderr);
  assert.deepEqual(parked.calls.filter((call) => call.startsWith('rename')), ['scope', 'scope-api', 'scope-rank', 'scope-tunnel'].map((name) => `rename ${name} ${name}-legacy`));
  assert.ok(!parked.calls.some((call) => /(^| )rm /.test(call) && call.includes('legacy')));
  assert.equal(good.state('previous-image'), null);

  const failed = host(files, LEGACY).run(['deploy', image('b')], image('b'));
  assert.equal(failed.status, 1);
  assert.deepEqual(failed.calls.filter((call) => call.startsWith('start')), ['start scope', 'start scope-api', 'start scope-rank', 'start scope-tunnel']);
});

test('production refuses to start without the owner files, to be seeded and to be reset', () => {
  const { run } = host({ environment: 'production', 'current-image': image('a') });
  for (const args of [['deploy', image('b')], ['seed'], ['reset'], ['deploy', 'registry.example.com/scope/scope:latest']]) {
    const { status, calls } = run(args);
    assert.equal(status, 2, args.join(' '));
    assert.deepEqual(calls, []);
  }
});
