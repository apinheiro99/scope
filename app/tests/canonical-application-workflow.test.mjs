// tests/canonical-application-workflow.test.mjs — regression coverage for
// Taiga Story #103 (Canonical Application Workflow): NOT_APPLIED / IN_PROCESS
// / APPLIED are canonical, ALREADY_APPLIED is rejected, and the valid
// transitions (NOT_APPLIED<->IN_PROCESS, IN_PROCESS->APPLIED, NOT_APPLIED
// ->APPLIED direct-apply) work end to end through the real set-status.ts
// CLI. Every sandbox isolates BOTH the markdown tracker and the PostgreSQL DB
// path (REP-0020: tracker.ts's DB_PATH resolves independently of the
// markdown override, so a partial isolation still falls through to the
// real app/PostgreSQL test database) — same pattern as set-status-tests.ts.

import { PROCESS_TIMEOUT_MS } from './support/process-timeout.ts';
import { pass, fail } from './helpers.mjs';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadCanonicalStates, resolveCanonicalState } from '../src/tracker/utils.mjs';
import { seedTrackerDb } from './support/tracker-fixture.ts';


const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const NODE = process.execPath;
const STATES_FILE = join(ROOT, 'templates', 'states.yml');

const ok = (name, fn) => { try { fn(); pass(name); } catch (e) { fail(`${name} — ${e.message}`); } };

function makeSandbox(trackerContent) {
  const dir = mkdtempSync(join(tmpdir(), 'co-canonical-workflow-'));
  const tracker = join(dir, 'applications.md');
  writeFileSync(tracker, trackerContent);
  const lock = join(dir, 'scope-merge-tracker-test.lock');
  const db = join(dir, 'scope-test'); // isolated — never app/PostgreSQL test database (REP-0020)
  // The DB is the only operational source (Task #839): load the fixture into it with the explicit import.
  seedTrackerDb({ tracker, db });
  return { dir, tracker, lock, db };
}

function runSetStatus(args, sandbox) {
  const env = {
    ...process.env,
    SCOPE_TRACKER: sandbox.tracker,
    SCOPE_TRACKER_LOCK: sandbox.lock,
    SCOPE_DB: sandbox.db,
    SCOPE_TRACKER_DB: sandbox.db,
  };
  try {
    const stdout = execFileSync(NODE, [join(ROOT, 'src/cli/tracker/set-status.ts'), ...args], {
      cwd: ROOT, env, encoding: 'utf-8', timeout: PROCESS_TIMEOUT_MS, stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { code: 0, stdout, stderr: '' };
  } catch (e) {
    return { code: e.status ?? 1, stdout: e.stdout || '', stderr: e.stderr || '' };
  }
}

function readTracker(sandbox) {
  return readFileSync(sandbox.tracker, 'utf-8');
}

const TRACKER = `# Applications Tracker

| # | Date | Company | Role | Score | Status | PDF | Report | Notes |
|---|------|---------|------|-------|--------|-----|--------|-------|
| 1 | 2026-06-01 | Acme | Backend Engineer | 4.2/5 | Not Applied | ❌ | — | — |
`;

console.log('\ncanonical states — states.yml vocabulary');

ok('states.yml exposes not_applied, in_process, applied (no already_applied)', () => {
  const states = loadCanonicalStates(STATES_FILE);
  const ids = states.map(s => s.id);
  assert.ok(ids.includes('not_applied'), 'not_applied missing');
  assert.ok(ids.includes('in_process'), 'in_process missing');
  assert.ok(ids.includes('applied'), 'applied missing');
  assert.ok(!ids.includes('already_applied'), 'already_applied must not be canonical');
});

ok('resolveCanonicalState resolves NOT_APPLIED/IN_PROCESS/APPLIED case-insensitively', () => {
  const states = loadCanonicalStates(STATES_FILE);
  assert.equal(resolveCanonicalState('NOT_APPLIED', states), 'Not Applied');
  assert.equal(resolveCanonicalState('not applied', states), 'Not Applied');
  assert.equal(resolveCanonicalState('IN_PROCESS', states), 'In Process');
  assert.equal(resolveCanonicalState('in process', states), 'In Process');
  assert.equal(resolveCanonicalState('APPLIED', states), 'Applied');
});

ok('resolveCanonicalState rejects ALREADY_APPLIED — returns null, not an alias', () => {
  const states = loadCanonicalStates(STATES_FILE);
  assert.equal(resolveCanonicalState('ALREADY_APPLIED', states), null);
  assert.equal(resolveCanonicalState('already_applied', states), null);
  assert.equal(resolveCanonicalState('Already Applied', states), null);
});

console.log('\nset-status.ts — canonical transitions (real CLI, isolated sandbox)');

ok('NOT_APPLIED -> IN_PROCESS', () => {
  const sb = makeSandbox(TRACKER);
  try {
    const r = runSetStatus(['1', 'In Process'], sb);
    assert.equal(r.code, 0, `expected success, got code=${r.code}\n${r.stdout}${r.stderr}`);
    assert.match(readTracker(sb), /\| 1 \|[^\n]*\| In Process \|/);
  } finally { rmSync(sb.dir, { recursive: true, force: true }); }
});

ok('IN_PROCESS -> NOT_APPLIED (reversible)', () => {
  const sb = makeSandbox(TRACKER.replace('Not Applied', 'In Process'));
  try {
    const r = runSetStatus(['1', 'Not Applied'], sb);
    assert.equal(r.code, 0, `expected success, got code=${r.code}\n${r.stdout}${r.stderr}`);
    assert.match(readTracker(sb), /\| 1 \|[^\n]*\| Not Applied \|/);
  } finally { rmSync(sb.dir, { recursive: true, force: true }); }
});

ok('IN_PROCESS -> APPLIED', () => {
  const sb = makeSandbox(TRACKER.replace('Not Applied', 'In Process'));
  try {
    const r = runSetStatus(['1', 'Applied'], sb);
    assert.equal(r.code, 0, `expected success, got code=${r.code}\n${r.stdout}${r.stderr}`);
    assert.match(readTracker(sb), /\| 1 \|[^\n]*\| Applied \|/);
  } finally { rmSync(sb.dir, { recursive: true, force: true }); }
});

ok('NOT_APPLIED -> APPLIED (direct-apply, allowed per Story #103 decision)', () => {
  const sb = makeSandbox(TRACKER);
  try {
    const r = runSetStatus(['1', 'Applied'], sb);
    assert.equal(r.code, 0, `expected success, got code=${r.code}\n${r.stdout}${r.stderr}`);
    assert.match(readTracker(sb), /\| 1 \|[^\n]*\| Applied \|/);
  } finally { rmSync(sb.dir, { recursive: true, force: true }); }
});

ok('ALREADY_APPLIED is rejected with a clear error, tracker untouched', () => {
  const sb = makeSandbox(TRACKER);
  try {
    const before = readTracker(sb);
    const r = runSetStatus(['1', 'ALREADY_APPLIED', '--json'], sb);
    assert.notEqual(r.code, 0, 'ALREADY_APPLIED must not succeed');
    let parsed = null;
    try { parsed = JSON.parse(r.stdout); } catch {}
    assert.equal(parsed?.code, 'invalid-state', `expected invalid-state, got ${JSON.stringify(parsed)}`);
    assert.equal(readTracker(sb), before, 'tracker must be unmodified on rejection');
  } finally { rmSync(sb.dir, { recursive: true, force: true }); }
});
