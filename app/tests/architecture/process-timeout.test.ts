// tests/architecture/process-timeout.test.ts — guardrail: a test-spawned process never carries its own 30 s limit.
//
// RULE: a process-level limit in a test (`timeout:` on execFileSync / spawnSync / execFile / a browser launch) uses
// PROCESS_TIMEOUT_MS (tests/support/process-timeout.ts, 3 min). A literal 30 s there is flaky on the shared GitLab runner
// (pipeline 271: `spawnSync node ETIMEDOUT`; pipeline 272, same code, passed). Not covered, on purpose: UI waits
// (tests/visual), polling deadlines, network `timeoutMs`, and production code. See "Process timeouts" in docs/ARCHITECTURE.md#test-architecture.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pass, fail } from '../helpers.mjs';
import { PROCESS_TIMEOUT_MS } from '../support/process-timeout.ts';
import { APP_ROOT } from '../support/canonical-layout.ts';

console.log('\nprocess timeout guardrail (no local 30 s process limit in tests)');

const TESTS = join(APP_ROOT, 'tests');
const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? (n === 'node_modules' || n === 'visual' ? [] : walk(p)) : /\.(?:ts|mjs)$/.test(n) ? [p] : [];
});

// `timeout: 30000` / `timeout: 30_000` exactly (not `timeoutMs`, not 300000). This file is skipped: it quotes the pattern.
const LOCAL_30S = /\btimeout:\s*30_?000\b/;
const offenders = walk(TESTS)
  .filter((f) => !f.endsWith('architecture/process-timeout.test.ts'))
  .flatMap((f) => readFileSync(f, 'utf8').split('\n').flatMap((line, i) => (LOCAL_30S.test(line) ? [`${relative(APP_ROOT, f)}:${i + 1}`] : [])));

if (offenders.length === 0) pass('no test carries a local 30 s process timeout');
else fail(`${offenders.length} local 30 s process timeout(s); use PROCESS_TIMEOUT_MS from tests/support/process-timeout.ts: ${offenders.slice(0, 8).join(', ')}`);

if (PROCESS_TIMEOUT_MS === 180_000) pass('PROCESS_TIMEOUT_MS is 3 minutes');
else fail(`PROCESS_TIMEOUT_MS is ${PROCESS_TIMEOUT_MS}ms, expected 180000`);

const helpers = readFileSync(join(TESTS, 'helpers.mjs'), 'utf8');
if (/DEFAULT_SCRIPT_TIMEOUT_MS\s*=\s*PROCESS_TIMEOUT_MS/.test(helpers)) pass('run() default budget is the shared constant');
else fail('DEFAULT_SCRIPT_TIMEOUT_MS no longer derives from PROCESS_TIMEOUT_MS');
