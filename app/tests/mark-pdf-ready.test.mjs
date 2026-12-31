// tests/mark-pdf-ready.test.mjs — regression coverage for mark-pdf-ready.mjs (#2172).
//
// mark-pdf-ready.mjs is the canonical write path for the tracker's PDF column
// (❌→✅), used by the web dashboard's "pdf" mode after the backend confirms a
// successful render. Same sandboxing pattern as set-status-tests.ts /
// tracker-columns-tests.ts: a throwaway tracker via the SCOPE_TRACKER /
// SCOPE_TRACKER_LOCK env overrides tracker-utils.mjs already respects.
//
// Auto-discovered by test-all.mjs (tests/**/*.test.mjs, #1440) — imported
// in-process alongside every other discovered suite, so this file must NEVER
// exit the process itself; only pass()/fail() from ./helpers.mjs.
import { PROCESS_TIMEOUT_MS } from './support/process-timeout.ts';
import { pass, fail, NODE, ROOT } from './helpers.mjs';
import { join } from 'path';
import { execFileSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync } from 'fs';
import { tmpdir } from 'os';
import { seedTrackerDb } from './support/tracker-fixture.ts';

console.log('\nmark-pdf-ready.mjs — PDF column write path');

// Create a sandbox dir holding a tracker file, isolated from the real one.
function makeSandbox(trackerContent) {
  const dir = mkdtempSync(join(tmpdir(), 'co-markpdf-'));
  const tracker = join(dir, 'applications.md');
  writeFileSync(tracker, trackerContent);
  // Must live under tmpdir and use the SCOPE lock-name prefix (see
  // trackerLockDirFor) or it's ignored — still safe, just a shared-lock risk.
  const lock = join(dir, 'scope-merge-tracker-test.lock');
  // REP-0020: tracker.ts's DB_PATH resolves independently of the markdown
  // path override above, so a sandbox that redirects only SCOPE_TRACKER
  // still lets the DB-first write path fall through to the real
  // app/PostgreSQL test database. Every sandbox gets its own throwaway DB file too.
  const db = join(dir, 'scope-test');
  // The DB is the only operational source (Task #839): load the fixture into it with the explicit import.
  seedTrackerDb({ tracker, db });
  return { dir, tracker, lock, db };
}

function readTracker(sandbox) {
  return readFileSync(sandbox.tracker, 'utf-8');
}

// Run mark-pdf-ready.mjs against a sandboxed tracker. Returns { code, stdout, stderr }.
function runMarkPdfReady(args, sandbox, extraEnv = {}) {
  if (!sandbox.db) {
    throw new Error('runMarkPdfReady: sandbox is missing db (SCOPE_TRACKER_DB) — every sandbox must isolate the DB path too, or mark-pdf-ready.mjs falls through to the real app/PostgreSQL test database (REP-0020)');
  }
  const env = {
    ...process.env,
    SCOPE_TRACKER: sandbox.tracker,
    SCOPE_TRACKER_LOCK: sandbox.lock,
    SCOPE_DB: sandbox.db,
    SCOPE_TRACKER_DB: sandbox.db,
    ...extraEnv,
  };
  try {
    const stdout = execFileSync(NODE, [join(ROOT, 'scripts/maintenance/mark-pdf-ready.mjs'), ...args], {
      cwd: ROOT, env, encoding: 'utf-8', timeout: PROCESS_TIMEOUT_MS, stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { code: 0, stdout, stderr: '' };
  } catch (e) {
    return { code: e.status ?? 1, stdout: e.stdout || '', stderr: e.stderr || '' };
  }
}

const TRACKER_9 = `# Applications Tracker

| # | Date | Company | Role | Score | Status | PDF | Report | Notes |
|---|------|---------|------|-------|--------|-----|--------|-------|
| 1 | 2026-06-01 | Acme | Backend Engineer | 4.2/5 | Evaluated | ❌ | [1](../reports/001-acme-2026-06-01.md) | strong infra fit |
| 2 | 2026-06-02 | Globex | Platform Engineer | 4.0/5 | Evaluated | ✅ | [2](../reports/002-globex-2026-06-02.md) | — |
`;

const TRACKER_10_VIA = `# Applications Tracker

| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |
|---|------|---------|-----|------|-------|--------|-----|--------|-------|
| 3 | 2026-06-03 | Initech | — | AI Engineer | 4.5/5 | Evaluated | ❌ | [3](../reports/003-initech-2026-06-03.md) | — |
`;

const TRACKER_DUP_REPORT = `# Applications Tracker

| # | Date | Company | Role | Score | Status | PDF | Report | Notes |
|---|------|---------|------|-------|--------|-----|--------|-------|
| 8 | 2026-06-08 | University of Alberta | Curriculum Coordinator | 3.8/5 | Evaluated | ❌ | [9](../reports/009-university-of-alberta-2026-06-08.md) | dup report link |
| 9 | 2026-06-09 | Esri Canada | Talent Development | 4.1/5 | Evaluated | ❌ | [9](../reports/009-esri-canada-2026-06-09.md) | dup report link |
`;

// ── 1. Happy path: flips ❌→✅ for the row linking the given report# ──
{
  // Given a 9-column tracker with report #1 (Acme) marked ❌
  const sb = makeSandbox(TRACKER_9);
  try {
    // When mark-pdf-ready is run for report #1
    const r = runMarkPdfReady(['1'], sb);
    const content = readTracker(sb);

    // Then it exits 0 and Acme's PDF cell flips to ✅, other rows untouched
    if (r.code === 0 && /\| 1 \| 2026-06-01 \| Acme \| Backend Engineer \| 4.2\/5 \| Evaluated \| ✅ \|/.test(content)) {
      pass('happy path: PDF cell flipped ❌→✅ for the matching report');
    } else {
      fail(`happy path: code=${r.code}; row not updated correctly\n${r.stdout}${r.stderr}`);
    }
    if (content.includes('| 2 | 2026-06-02 | Globex | Platform Engineer | 4.0/5 | Evaluated | ✅ |')) {
      pass('happy path: other rows untouched');
    } else {
      fail('happy path: other rows were modified');
    }
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
}

// ── 2. Idempotent re-run: row already ✅ ──
{
  // Given a tracker where report #2 (Globex) is already ✅
  const sb = makeSandbox(TRACKER_9);
  try {
    const before = readTracker(sb);

    // When mark-pdf-ready is run again for report #2
    const r = runMarkPdfReady(['2', '--json'], sb);
    let parsed = null;
    try { parsed = JSON.parse(r.stdout); } catch { /* asserted below */ }

    // Then it exits 0, reports changed:false, and writes nothing
    if (r.code === 0 && parsed?.changed === false && readTracker(sb) === before) {
      pass('idempotent re-run: already-✅ row is a no-op success');
    } else {
      fail(`idempotent re-run: code=${r.code} json=${JSON.stringify(parsed)}\n${r.stdout}${r.stderr}`);
    }
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
}

// ── 3. Not-found report number ──
{
  // Given a tracker with no row linking report #999
  const sb = makeSandbox(TRACKER_9);
  try {
    const before = readTracker(sb);

    // When mark-pdf-ready is run for report #999
    const r = runMarkPdfReady(['999', '--json'], sb);
    let parsed = null;
    try { parsed = JSON.parse(r.stdout); } catch { /* asserted below */ }

    // Then it fails closed with exit 2 and writes nothing
    if (r.code === 2 && parsed?.code === 'not-found' && readTracker(sb) === before) {
      pass('not-found: unknown report number fails closed without writing');
    } else {
      fail(`not-found: code=${r.code} json=${JSON.stringify(parsed)}\n${r.stdout}${r.stderr}`);
    }
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
}

// ── 4. Ambiguous: two rows link the same report number ──
{
  // Given two tracker rows that both link report #9 (a tracker data bug)
  const sb = makeSandbox(TRACKER_DUP_REPORT);
  try {
    const before = readTracker(sb);

    // When mark-pdf-ready is run for report #9
    const r = runMarkPdfReady(['9', '--json'], sb);
    let parsed = null;
    try { parsed = JSON.parse(r.stdout); } catch { /* asserted below */ }

    // Then it refuses to guess: exit 3, both candidates listed, nothing written
    if (r.code === 3 && parsed?.code === 'ambiguous' && parsed.candidates?.length === 2 && readTracker(sb) === before) {
      pass('ambiguous: duplicate report link fails closed with both candidates');
    } else {
      fail(`ambiguous: code=${r.code} json=${JSON.stringify(parsed)}\n${r.stdout}${r.stderr}`);
    }
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
}

// ── 5. --dry-run writes nothing ──
{
  // Given a 9-column tracker with report #1 (Acme) marked ❌
  const sb = makeSandbox(TRACKER_9);
  try {
    const before = readTracker(sb);

    // When mark-pdf-ready is run with --dry-run for report #1
    const r = runMarkPdfReady(['1', '--dry-run', '--json'], sb);
    let parsed = null;
    try { parsed = JSON.parse(r.stdout); } catch { /* asserted below */ }

    // Then it exits 0, reports dryRun:true, changed:true (it WOULD flip ❌→✅), and the file is untouched
    if (r.code === 0 && parsed?.dryRun === true && parsed?.changed === true && readTracker(sb) === before) {
      pass('--dry-run: resolves and reports without writing');
    } else {
      fail(`--dry-run: code=${r.code} json=${JSON.stringify(parsed)}\n${r.stdout}${r.stderr}`);
    }
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
}

// ── 5b. --dry-run on an already-✅ row reports changed:false ──
{
  // Given a 9-column tracker where report #2 (Globex) is already ✅
  const sb = makeSandbox(TRACKER_9);
  try {
    const before = readTracker(sb);

    // When mark-pdf-ready is run with --dry-run for report #2
    const r = runMarkPdfReady(['2', '--dry-run', '--json'], sb);
    let parsed = null;
    try { parsed = JSON.parse(r.stdout); } catch { /* asserted below */ }

    // Then it exits 0, reports dryRun:true, changed:false (nothing to do), and the file is untouched
    if (r.code === 0 && parsed?.dryRun === true && parsed?.changed === false && readTracker(sb) === before) {
      pass('--dry-run on already-✅ row: reports changed:false');
    } else {
      fail(`--dry-run already-✅: code=${r.code} json=${JSON.stringify(parsed)}\n${r.stdout}${r.stderr}`);
    }
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
}

// ── 6. --json output shape on success ──
{
  // Given a 9-column tracker with report #1 (Acme) marked ❌
  const sb = makeSandbox(TRACKER_9);
  try {
    // When mark-pdf-ready is run with --json for report #1
    const r = runMarkPdfReady(['1', '--json'], sb);
    let parsed = null;
    try { parsed = JSON.parse(r.stdout); } catch { /* asserted below */ }

    // Then the JSON carries the row identity and the report number resolved
    if (r.code === 0 && parsed?.changed === true && parsed?.num === 1
        && parsed?.company === 'Acme' && parsed?.reportNum === 1 && typeof parsed?.tracker === 'string') {
      pass('--json: success payload carries changed/num/company/reportNum/tracker');
    } else {
      fail(`--json shape: code=${r.code} json=${JSON.stringify(parsed)}\n${r.stdout}${r.stderr}`);
    }
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
}

// ── 7. 10-column layout with a Via column ──
// Post-ADR-0008 (DB-first tracker writes): the DB now carries optional extra
// columns (location/via/url/applylink/followup — tracker-parse.mjs's own
// vocabulary) alongside the canonical 9, and stores the tracker's actual
// header line so renderMarkdownFromDb reproduces this exact layout rather
// than collapsing to the canonical 9 columns.
{
  // Given a 10-column tracker (Via column inserted) with report #3 marked ❌
  const sb = makeSandbox(TRACKER_10_VIA);
  try {
    // When mark-pdf-ready is run for report #3
    const r = runMarkPdfReady(['3'], sb);
    const content = readTracker(sb);

    // Then the PDF cell flips ✅ and the Via cell round-trips untouched
    if (r.code === 0 && /\| 3 \| 2026-06-03 \| Initech \| — \| AI Engineer \| 4.5\/5 \| Evaluated \| ✅ \|/.test(content)) {
      pass('10-col layout: PDF cell flipped ✅, Via column preserved through the DB-first write');
    } else {
      fail(`10-col layout: code=${r.code}; row not updated correctly\n${r.stdout}${r.stderr}\n${content}`);
    }
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
}

// ── 8. Human-readable (non --json) stdout text ──
{
  // Given a 9-column tracker: report #1 (Acme, ❌) and report #2 (Globex, already ✅)
  const sb = makeSandbox(TRACKER_9);
  try {
    // When mark-pdf-ready is run for report #1 (will flip) and report #2 (already ready)
    const marked = runMarkPdfReady(['1'], sb);
    const already = runMarkPdfReady(['2'], sb);

    // Then the printed verb matches what actually happened
    if (marked.code === 0 && /marked PDF ready/.test(marked.stdout)) {
      pass('human-readable: flipped row prints "marked PDF ready"');
    } else {
      fail(`human-readable marked: code=${marked.code} stdout=${marked.stdout}${marked.stderr}`);
    }
    if (already.code === 0 && /already PDF ready/.test(already.stdout)) {
      pass('human-readable: already-✅ row prints "already PDF ready"');
    } else {
      fail(`human-readable already: code=${already.code} stdout=${already.stdout}${already.stderr}`);
    }
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
}

// ── 9. Usage error: no args ──
{
  // Given no tracker state matters — this fails during arg parsing
  const sb = makeSandbox(TRACKER_9);
  try {
    // When mark-pdf-ready is run with no arguments
    const r = runMarkPdfReady([], sb);

    // Then it exits 1 with usage text
    if (r.code === 1 && /Usage/i.test(r.stderr + r.stdout)) {
      pass('usage: no args exits 1 with usage text');
    } else {
      fail(`usage: code=${r.code}\n${r.stdout}${r.stderr}`);
    }
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
}

// ── 10. No applications recorded in the database -> exit 2 ──
{
  // Given a database with no applications (applications.md absent: it is only a generated view)
  const dir = mkdtempSync(join(tmpdir(), 'co-markpdf-missing-'));
  const sandbox = { tracker: join(dir, 'does-not-exist.md'), lock: join(dir, 'scope-merge-tracker-test.lock'), db: join(dir, 'scope-test') };
  try {
    // When mark-pdf-ready is run for any report number
    const r = runMarkPdfReady(['1', '--json'], sandbox);
    let parsed = null;
    try { parsed = JSON.parse(r.stdout); } catch { /* asserted below */ }

    // Then it fails closed with exit 2 (row-not-found family, not a usage error)
    if (r.code === 2 && parsed?.code === 'empty-tracker') {
      pass('empty database: exit 2 with empty-tracker code');
    } else {
      fail(`empty database: code=${r.code} json=${JSON.stringify(parsed)}\n${r.stdout}${r.stderr}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── 11. Tracker with no PDF column -> exit 1 ──
{
  // Given a header that resolveColumns recognizes as an alias-based header
  // (num/company/role/score/status all present, so it does NOT fall back to
  // LEGACY_COLMAP — which does have a pdf column) but genuinely omits PDF
  const NO_PDF_COLUMN = `# Applications Tracker

| # | Date | Company | Role | Score | Status | Report | Notes |
|---|------|---------|------|-------|--------|--------|-------|
| 1 | 2026-06-01 | Acme | Backend Engineer | 4.2/5 | Evaluated | [1](../reports/001-acme-2026-06-01.md) | — |
`;
  const sb = makeSandbox(NO_PDF_COLUMN);
  try {
    // When mark-pdf-ready is run for any report number
    const r = runMarkPdfReady(['1', '--json'], sb);
    let parsed = null;
    try { parsed = JSON.parse(r.stdout); } catch { /* asserted below */ }

    // Then it exits 1 with the no-pdf-column code, not a crash
    if (r.code === 1 && parsed?.code === 'no-pdf-column') {
      pass('no-pdf-column: exit 1 when the tracker has no PDF column');
    } else {
      fail(`no-pdf-column: code=${r.code} json=${JSON.stringify(parsed)}\n${r.stdout}${r.stderr}`);
    }
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
}

// ── 12. Lock timeout: structured exit 4, no write ──
{
  // Given a lock already held by a live process (our own PID can never be recovered)
  const sb = makeSandbox(TRACKER_9);
  const before = readTracker(sb);
  mkdirSync(sb.lock, { recursive: true });
  writeFileSync(join(sb.lock, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'test', tracker: sb.tracker }));
  try {
    // When mark-pdf-ready is run against that locked tracker with a short timeout
    const r = runMarkPdfReady(['1', '--json'], sb, { SCOPE_TRACKER_LOCK_TIMEOUT_MS: '300' });
    let parsed = null;
    try { parsed = JSON.parse(r.stdout); } catch { /* asserted below */ }

    // Then it times out with exit 4 and writes nothing
    if (r.code === 4 && parsed?.code === 'lock-timeout' && readTracker(sb) === before) {
      pass('lock-timeout: exit 4 with structured JSON error, tracker untouched');
    } else {
      fail(`lock-timeout: code=${r.code} (want 4)\n${r.stdout}${r.stderr}`);
    }
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
}

// ── 13. Non-timeout lock failure -> exit 1, not lock-timeout ──
{
  // Given a lock path whose parent is a regular file (mkdir fails with
  // ENOTDIR — a config error, not a busy lock)
  const dir = mkdtempSync(join(tmpdir(), 'co-markpdf-lockerr-'));
  const tracker = join(dir, 'applications.md');
  writeFileSync(tracker, TRACKER_9);
  const blocker = join(dir, 'scope-merge-tracker-blocker');
  writeFileSync(blocker, 'not a directory');
  const badLock = join(blocker, 'scope-merge-tracker-bad.lock');
  try {
    // When mark-pdf-ready is run against that unusable lock path
    const r = runMarkPdfReady(['1', '--json'], { tracker, lock: badLock, db: join(dir, 'scope-test') });
    let parsed = null;
    try { parsed = JSON.parse(r.stdout); } catch { /* asserted below */ }

    // Then it fails as a config error (exit 1), keeping exit 4 reserved for retryable timeouts
    if (r.code === 1 && parsed?.code === 'lock-error') {
      pass('lock-error: filesystem lock failure exits 1, not lock-timeout');
    } else {
      fail(`lock-error: code=${r.code} (want 1) json=${parsed?.code}\n${r.stdout}${r.stderr}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── 14. Write failure surfaces as a structured error, not a stack ──
{
  if (process.platform !== 'win32' && process.getuid?.() === 0) {
    pass('write-failure: skipped (running as root — directory permissions are not enforced)');
  } else {
    // Given the tracker's directory is readable but not writable
    const dir = mkdtempSync(join(tmpdir(), 'co-markpdf-wf-'));
    const roDir = join(dir, 'ro');
    mkdirSync(roDir);
    const tracker = join(roDir, 'applications.md');
    writeFileSync(tracker, TRACKER_9);
    seedTrackerDb({ tracker, db: join(dir, 'scope-test') });
    const lock = join(dir, 'scope-merge-tracker-wf.lock');
    // On Windows, directory read-only bits don't block file creation — deny
    // write-data/append-data for Everyone (*S-1-1-0) via icacls instead
    // (mirrors set-status-tests.ts's write-failure test).
    const denyWrite = () => process.platform === 'win32'
      ? execFileSync('icacls', [roDir, '/deny', '*S-1-1-0:(WD,AD)'])
      : chmodSync(roDir, 0o555);
    const restore = () => process.platform === 'win32'
      ? execFileSync('icacls', [roDir, '/remove:d', '*S-1-1-0'])
      : chmodSync(roDir, 0o755);
    denyWrite();
    try {
      // When mark-pdf-ready tries to flip report #1's PDF cell
      const r = runMarkPdfReady(['1', '--json'], { tracker, lock, db: join(dir, 'scope-test') });
      let parsed = null;
      try { parsed = JSON.parse(r.stdout); } catch { /* asserted below */ }

      // Then the atomic write's failure surfaces as a structured error, not a raw stack trace
      if (r.code === 1 && parsed?.code === 'write-failure') {
        pass('write-failure: structured JSON error instead of a raw stack');
      } else {
        fail(`write-failure: code=${r.code} json=${parsed?.code}\n${r.stdout}${r.stderr}`);
      }
    } finally {
      restore();
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
