// Tests never write the owner's files: every test process and stack works in a throwaway private directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT } from './helpers.mjs';
import { assertThrowawayPrivateDir, useThrowawayPrivateDir } from './support/private-dir.ts';

// Stands for the owner's folder: anything outside the temp dir. It is never created.
const OWNER = '/scope-owner-data';
const inTmp = (path: string | undefined) => Boolean(path?.startsWith(`${tmpdir()}/`));

test('refuses a private folder or a master key that is not throwaway', () => {
  assert.throws(() => assertThrowawayPrivateDir({ SCOPE_PRIVATE_DIR: OWNER }), /refusing/);
  assert.throws(() => assertThrowawayPrivateDir({ SCOPE_MASTER_KEY_PATH: `${OWNER}/secrets/master-key` }), /refusing/);
  assert.doesNotThrow(() => assertThrowawayPrivateDir({ SCOPE_PRIVATE_DIR: join(tmpdir(), 'x') }));
});

test('replaces inherited real locations, including settings that point inside the real folder', () => {
  const env: NodeJS.ProcessEnv = { SCOPE_PRIVATE_DIR: OWNER, SCOPE_MASTER_KEY_PATH: `${OWNER}/secrets/master-key`, SCOPE_TRACKER: `${OWNER}/data/applications.md` };
  useThrowawayPrivateDir(env);
  assert.ok(inTmp(env.SCOPE_PRIVATE_DIR));
  assert.ok(env.SCOPE_MASTER_KEY_PATH?.startsWith(`${env.SCOPE_PRIVATE_DIR}/`));
  assert.equal(env.SCOPE_TRACKER, undefined);
});

test('keeps an unset folder unset, unless a stack requires one', () => {
  const env: NodeJS.ProcessEnv = {};
  useThrowawayPrivateDir(env);
  assert.equal(env.SCOPE_PRIVATE_DIR, undefined);
  useThrowawayPrivateDir(env, { required: true });
  assert.ok(inTmp(env.SCOPE_PRIVATE_DIR));
});

test('the shared test helpers isolate the process that imports them', () => {
  const seen = execFileSync(process.execPath, ['--input-type=module', '-e', "await import('./tests/helpers.mjs'); process.stdout.write(process.env.SCOPE_PRIVATE_DIR)"], {
    cwd: ROOT, env: { ...process.env, SCOPE_PRIVATE_DIR: OWNER }, encoding: 'utf8',
  });
  assert.ok(inTmp(seen), seen);
});

test('every test stack requires a throwaway folder', () => {
  const stacks = readdirSync(join(ROOT, 'tests', 'support')).filter((name) => name.endsWith('-stack.ts'));
  assert.ok(stacks.length >= 2);
  for (const name of stacks) assert.match(readFileSync(join(ROOT, 'tests', 'support', name), 'utf8'), /useThrowawayPrivateDir\(process\.env, \{ required: true \}\)/, name);
});
