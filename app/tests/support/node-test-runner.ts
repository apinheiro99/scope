// tests/support/node-test-runner.ts — runs the node:test files of ONE directory and fails closed on zero (Issue #823).
//
// `node --test "<glob>"` exits 0 with "tests 0" when the glob matches nothing (a typo, a moved directory, a runtime
// that does not expand globs), so an architecture guardrail could silently stop running while CI stayed green.
// Usage: node tests/support/node-test-runner.ts <dir relative to app/> [minimum files, default 1]
import { readdirSync } from 'fs';
import { join, resolve } from 'path';
import { spawnSync } from 'child_process';
import './private-dir.ts'; // the spawned test files inherit a throwaway private folder

const APP_ROOT = resolve(import.meta.dirname, '..', '..');

const dir = process.argv[2];
const minimum = Number(process.argv[3] ?? 1);
if (!dir || !Number.isInteger(minimum) || minimum < 1) {
  console.error('usage: node-test-runner.ts <dir relative to app/> [minimum files >= 1]');
  process.exit(2);
}

let files: string[] = [];
try {
  files = readdirSync(resolve(APP_ROOT, dir)).filter((f) => /\.test\.(mjs|ts)$/.test(f)).sort().map((f) => join(dir, f));
} catch {
  // an unreadable directory counts as zero files
}
if (files.length < minimum) {
  console.error(`❌ ${dir}: found ${files.length} node:test file(s), expected at least ${minimum} — failing closed`);
  process.exit(1);
}

const run = spawnSync(process.execPath, ['--test', ...files], { cwd: APP_ROOT, stdio: 'inherit' });
process.exit(run.status ?? 1);
