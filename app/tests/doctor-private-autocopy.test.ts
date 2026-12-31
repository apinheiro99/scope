// tests/doctor-private-autocopy.test.ts — a new host has an empty private folder: the setup check still creates the mode files.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';

const APP = resolve(import.meta.dirname, '..');
const privateDir = mkdtempSync(join(tmpdir(), 'scope-private-'));
after(() => rmSync(privateDir, { recursive: true, force: true }));

test('the mode files are copied into a private folder that has no modes/ yet', () => {
  const run = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/doctor.ts', '--json'], {
    cwd: APP, encoding: 'utf8', env: { ...process.env, SCOPE_PRIVATE_DIR: privateDir },
  });
  const report = JSON.parse(run.stdout.trim().split('\n').pop()!);
  assert.ok(existsSync(join(privateDir, 'modes/_profile.md')), run.stdout + run.stderr);
  assert.ok(!report.missing.includes('modes/_profile.md'), report.missing.join(', '));
});
