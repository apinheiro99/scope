// tests/architecture/arch-web-discovery.test.ts — `test:arch` must run the web ui-architecture suites and fail closed on zero (Issue #823, Task #828).
//
// A quoted `node --test "<glob>"` exits 0 with "tests 0" when the glob matches nothing, so the web half of
// `test:arch` could stop running while the script stayed green. The script now delegates to
// tests/support/node-test-runner.ts, which counts the files itself and exits 1 below the minimum.
import { pass, fail, ROOT } from '../helpers.mjs';
import { join } from 'path';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { spawnSync } from 'child_process';

console.log('\ntest:arch web discovery fails closed (#823)');

const RUNNER = join(ROOT, 'tests', 'support', 'node-test-runner.ts');
const UI_ARCH = 'tests/web/ui-architecture';

function runner(...args: string[]) {
  return spawnSync(process.execPath, [RUNNER, ...args], { cwd: ROOT, encoding: 'utf8' });
}

const script: string = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts?.['test:arch'] ?? '';
if (script.includes('node-test-runner.ts') && script.includes(UI_ARCH) && !/node --test\s+"/.test(script)) {
  pass('package.json test:arch runs the web ui-architecture suites through the fail-closed runner, not a quoted glob');
} else {
  fail(`test:arch does not route ${UI_ARCH} through tests/support/node-test-runner.ts: ${script}`);
}

const empty = mkdtempSync(join(tmpdir(), 'arch-discovery-'));
try {
  const zero = runner(empty);
  if (zero.status === 1 && /failing closed/.test(zero.stderr)) {
    pass('a directory with zero node:test files exits 1 (fail closed)');
  } else {
    fail(`zero-file directory must exit 1 with a fail-closed message, got status=${zero.status} stderr=${zero.stderr}`);
  }
} finally {
  rmSync(empty, { recursive: true, force: true });
}

const missing = runner('tests/web/does-not-exist');
if (missing.status === 1) pass('a missing directory exits 1 (fail closed)');
else fail(`missing directory must exit 1, got status=${missing.status}`);

// Reach the real suites without running them again here: demand more files than exist and read the count.
const onDisk = readdirSync(join(ROOT, UI_ARCH)).filter((f) => /\.test\.(mjs|ts)$/.test(f)).length;
const tooMany = runner(UI_ARCH, String(onDisk + 1));
if (onDisk >= 1 && tooMany.status === 1 && tooMany.stderr.includes(`found ${onDisk} node:test file(s)`)) {
  pass(`the runner sees all ${onDisk} ui-architecture test files and enforces the minimum`);
} else {
  fail(`expected the runner to report ${onDisk} files and fail on minimum ${onDisk + 1}, got status=${tooMany.status} stderr=${tooMany.stderr}`);
}
