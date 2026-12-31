// tests/architecture/test-layout.test.ts — guardrail for the canonical test layout (Taiga Story #434, Issue #433).
//
// RULE: every executable product test lives under app/tests in a declared category, and that category has a
// runner that discovers it by structure (directory + file name), never by a hand-kept list.
//
// The rule itself is data, in tests/support/canonical-layout.ts. This file only asks the repository whether it obeys:
//   1. a test-looking file outside tests/ (app root, lib/, adapter-families/, test/, web/tests/ ...) is a violation,
//      except a documented, verified exception;
//   2. a directory named test/ tests/ __tests__/ ... outside the canonical root is a violation;
//   3. inside tests/, a test must sit in a declared category and carry a name its runner can discover;
//   4. support/ and fixtures/ must never hold suites;
//   5. the runners are wired structurally to the same layout (no hand-enumerated lists, scripts point at tests/).
// It does not accommodate history: a failing tree is a failing guardrail.
import { readFileSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { pass, fail } from '../helpers.mjs';
import { APP_ROOT, CATEGORIES, EXCEPTIONS, scanLayout, listAppFiles } from '../support/canonical-layout.ts';

console.log('\ntest layout guardrail (canonical root: app/tests)');

const files = listAppFiles();
const scan = scanLayout(files);

// ── baseline report (printed every run: makes the debt, and its absence, visible) ─────────────────────────────
const byRule = new Map<string, string[]>();
const accepted = new Map<string, number>();
for (const { rel, verdict } of scan.suites) {
  if (verdict.ok === true && 'category' in verdict) accepted.set(verdict.category, (accepted.get(verdict.category) ?? 0) + 1);
  else if (verdict.ok === true) accepted.set(`exception:${verdict.exception}`, (accepted.get(`exception:${verdict.exception}`) ?? 0) + 1);
  else {
    const list = byRule.get(verdict.rule) ?? [];
    list.push(`${rel}  — ${verdict.detail}`);
    byRule.set(verdict.rule, list);
  }
}
console.log(`  suites seen: ${scan.suites.length}; accepted: ${[...accepted.values()].reduce((a, b) => a + b, 0)}; violating: ${[...byRule.values()].reduce((a, b) => a + b.length, 0)}`);
for (const [cat, n] of [...accepted.entries()].sort()) console.log(`    ok   ${String(n).padStart(4)}  ${cat}`);

// ── 1/3/4. placement of every test-looking file ──────────────────────────────────────────────────────────────
const RULE_TEXT: Record<string, string> = {
  'outside-canonical-root': 'test-looking file outside app/tests (and not a documented exception)',
  'unknown-category': 'test under a tests/ directory that is not a declared category',
  'suite-in-support': 'suite inside support/ or fixtures/ (those are never executed)',
  'name-not-discoverable': 'test whose file name its category runner cannot discover (an orphan)',
};
for (const rule of Object.keys(RULE_TEXT)) {
  const list = byRule.get(rule) ?? [];
  if (list.length === 0) { pass(`no violation of "${rule}" (${RULE_TEXT[rule]})`); continue; }
  fail(`${list.length} file(s): ${RULE_TEXT[rule]}`);
  for (const line of list.slice(0, 80)) console.log(`      ${line}`);
  if (list.length > 80) console.log(`      … and ${list.length - 80} more`);
}

// ── 2. stray test directories ────────────────────────────────────────────────────────────────────────────────
if (scan.strayDirs.length === 0) pass('no test/ tests/ __tests__/ spec/ directory outside the canonical root');
else {
  fail(`${scan.strayDirs.length} directory(ies) named like a test directory outside app/tests (singular "test/" is forbidden)`);
  for (const d of scan.strayDirs) console.log(`      ${d}/`);
}
if (scan.unknownDirs.length === 0) pass('every tests/ top-level directory is a declared category');
else {
  fail(`${scan.unknownDirs.length} undeclared tests/ directory(ies): ${scan.unknownDirs.join(', ')} — add a category to tests/support/canonical-layout.ts or move them`);
}

// ── exceptions must still be true ────────────────────────────────────────────────────────────────────────────
for (const ex of EXCEPTIONS) {
  const err = ex.verify();
  if (err) fail(`exception "${ex.prefix}" is no longer justified: ${err}`);
  else pass(`documented exception "${ex.prefix}" verified (${ex.reason})`);
}
for (const cat of CATEGORIES) {
  const dir = join(APP_ROOT, 'tests', cat.dir);
  if (cat.dir && !existsSync(dir)) console.log(`  note: declared category "${cat.dir}/" has no directory yet`);
}

// ── 5. runners are wired structurally to this layout ─────────────────────────────────────────────────────────
const read = (rel: string) => (existsSync(join(APP_ROOT, rel)) ? readFileSync(join(APP_ROOT, rel), 'utf8') : '');
const runSuites = read('tests/run-suites.ts');
const suiteDiscovery = read('tests/support/suite-discovery.ts');
if (/support\/suite-discovery/.test(runSuites)
    && /CORE_EXCLUDED_DIRS/.test(suiteDiscovery)
    && /TESTS_DIR/.test(suiteDiscovery)
    && /canonical-layout/.test(suiteDiscovery)) {
  pass('run-suites.ts delegates discovery to the helper that derives exclusions from the layout contract');
} else {
  fail('core discovery is not wired through tests/support/suite-discovery.ts -> canonical-layout.ts');
}

const wrapper = read('tests/root-script-execution-and-semver.test.ts');
if (/support\/canonical-layout/.test(wrapper) && /standaloneSuites|discoverStandalone/.test(wrapper)) pass('standalone suites are discovered structurally by the wrapper');
else fail('tests/root-script-execution-and-semver.test.ts does not discover tests/standalone/ through the layout contract (hand-enumerated list)');
if (/name:\s*'[^']*(\.test|-tests)\.(mjs|ts)/.test(wrapper)) fail('the wrapper still hand-lists test files by name');
else pass('the wrapper holds no hand-listed test file names');

const pkg = JSON.parse(read('package.json') || '{}');
const scripts: Record<string, string> = pkg.scripts ?? {};
const need: [string, RegExp, string][] = [
  ['test:core', /run-suites\.ts/, 'core runner'],
  ['test:web', /tests\/web/, 'web runner pointing at tests/web'],
  ['test:arch', /architecture/, 'architecture guardrails'],
  ['test:visual', /playwright/, 'Playwright visual runner'],
  ['test:all', /test:core/, 'explicit aggregator'],
];
for (const [name, re, what] of need) {
  if (scripts[name] && re.test(scripts[name])) pass(`npm script "${name}" exists (${what})`);
  else fail(`npm script "${name}" missing or not pointing at the canonical layout (${what})`);
}
const strayRefs = Object.entries(scripts).filter(([, v]) => /(^|[\s"'])(?!tests\/)(?:\.\/)?[\w./-]*\.(?:test|spec)\.(?:mjs|ts)/.test(v) || /(^|[\s"'])test\//.test(v));
if (strayRefs.length === 0) pass('no npm script runs a test file outside tests/');
else for (const [k, v] of strayRefs) fail(`npm script "${k}" references a test outside the canonical root: ${v}`);

const pw = read('playwright.cv.config.mjs') + read('tests/visual/playwright.config.ts');
if (/testDir:\s*['"]\.\/tests\/visual/.test(pw) || /testDir:\s*['"]\.\/?['"]/.test(pw)) pass('Playwright config testDir is inside tests/visual');
else fail('Playwright visual config does not point testDir at tests/visual');

if (basename(APP_ROOT) !== 'app') console.log(`  note: running from a copy (${APP_ROOT})`);
