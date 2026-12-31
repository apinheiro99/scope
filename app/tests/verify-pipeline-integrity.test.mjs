// tests/verify-pipeline-integrity.test.mjs — verify-pipeline.mjs's report/tracker
// integrity checks: duplicate/orphan reports (#1425), cross-alphabet duplicate
// detection, orphan reference resolution (#1425 follow-up), duplicate tracker
// numbers (#1704), and a fresh report-number reservation surviving a real run.
//
// Extracted verbatim from test-all.mjs (Taiga SCOPE Story #2 / Task #14).
import { execFileSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { pathToFileURL } from 'url';
import { pass, fail, run, rmSync, ROOT, NODE } from './helpers.mjs';

// ── VERIFY-PIPELINE REPORT CHECKS (#1425) ───────────────────────
// Parallel evaluators can write two reports for the same company+role, and
// tracker dedup can leave a report file with no tracker row. verify-pipeline
// must surface both as warnings (not errors — re-evaluations are legitimate).
console.log('\n🧪 Testing verify-pipeline duplicate/orphan report checks...');
try {
  const vpTmp = mkdtempSync(join(tmpdir(), 'scope-verify-reports-'));
  try {
    const vpReports = join(vpTmp, 'reports');
    mkdirSync(vpReports, { recursive: true });
    const vpTracker = join(vpTmp, 'applications.md');
    const vpEnv = { ...process.env, SCOPE_TRACKER: vpTracker, SCOPE_REPORTS: vpReports, SCOPE_DB: join(vpTmp, 'scope-test') };

    const report = (company, role) =>
      `# Evaluación: ${company} — ${role}\n\n## Machine Summary\n\n\`\`\`yaml\ncompany: "${company}"\nrole: "${role}"\nscore: 4.2\n\`\`\`\n`;

    // #1 and #3 are the same role at Acme written by two concurrent workers;
    // #2 is a different Acme role (must NOT be flagged as duplicate);
    // #3 also has no tracker row (orphan — tracker dedup kept #1).
    writeFileSync(join(vpReports, '001-acme-2026-01-04.md'), report('Acme', 'Staff AI Engineer'));
    writeFileSync(join(vpReports, '002-acme-2026-01-05.md'), report('Acme', 'Platform Engineer'));
    writeFileSync(join(vpReports, '003-acme-2026-01-05.md'), report('Acme', 'Staff AI Engineer'));

    writeFileSync(vpTracker,
      '# Applications Tracker\n\n' +
      '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n' +
      '|---|------|---------|------|-------|--------|-----|--------|-------|\n' +
      '| 1 | 2026-01-04 | Acme | Staff AI Engineer | 4.2/5 | Evaluated | ❌ | [1](reports/001-acme-2026-01-04.md) | ok |\n' +
      '| 2 | 2026-01-05 | Acme | Platform Engineer | 4.0/5 | Evaluated | ❌ | [2](reports/002-acme-2026-01-05.md) | ok |\n');

    const vpOut = run(NODE, ['scripts/validation/verify-pipeline.mjs'], { env: vpEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    if (vpOut === null) {
      fail('verify-pipeline crashed on duplicate/orphan report fixture');
    } else {
      if (vpOut.includes('Duplicate reports for same company+role') &&
          vpOut.includes('001-acme-2026-01-04.md') && vpOut.includes('003-acme-2026-01-05.md')) {
        pass('duplicate reports for the same company+role are flagged (#1425)');
      } else {
        fail('duplicate company+role reports not flagged');
      }
      if (vpOut.includes('002-acme-2026-01-05.md') && /Duplicate reports[^\n]*002-acme/.test(vpOut)) {
        fail('different role at the same company falsely flagged as duplicate report');
      } else {
        pass('different role at the same company is not flagged as duplicate');
      }
      if (/Orphan report[^\n]*#3[^\n]*003-acme-2026-01-05\.md/.test(vpOut)) {
        pass('orphan report with no tracker row is flagged (#1425)');
      } else {
        fail('orphan report not flagged');
      }
      if (/Orphan report[^\n]*(001|002)-acme/.test(vpOut)) {
        fail('referenced report falsely flagged as orphan');
      } else {
        pass('referenced reports are not flagged as orphans');
      }
      // run() returns non-null only on exit 0 — warnings must not fail the check.
      pass('duplicate/orphan report findings stay warning-level (exit 0)');
    }

    // Clean fixture: one row, one report — both checks must pass green.
    rmSync(join(vpReports, '003-acme-2026-01-05.md'));
    const vpClean = run(NODE, ['scripts/validation/verify-pipeline.mjs'], { env: vpEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    if (vpClean !== null &&
        vpClean.includes('No duplicate reports for the same company+role') &&
        vpClean.includes('No orphan reports')) {
      pass('clean tracker+reports fixture passes both report checks');
    } else {
      fail('clean fixture did not pass duplicate/orphan report checks');
    }
  } finally {
    rmSync(vpTmp, { recursive: true, force: true });
  }
} catch (e) {
  fail(`verify-pipeline report checks crashed: ${e.message}`);
}

// ── VERIFY-PIPELINE, THE ALPHABET THE FIXTURE ABOVE DOES NOT COVER ──────
// The fixture above proves the duplicate MECHANISM works. Every string in it
// is ASCII, so it cannot tell "the detector works" apart from "the detector
// works for Latin names" — and the difference is not academic. `İ`.toLowerCase()
// yields `i` + U+0307 (a combining dot that survives normalization), so
// `İstanbul Tekstil` and `Istanbul Tekstil` key differently and the duplicate
// goes UNDETECTED. That is the opposite failure to the one fixed in #2393,
// where every non-Latin name collapsed to '' and everything collided: that was
// loud and got fixed. This one is silent, and it is the integrity checker
// itself that returns the green.
//
// THIS TEST PINS TODAY'S BEHAVIOR ON PURPOSE. It is not an endorsement: the
// targeted fix (strip U+0307 after lowercasing) is measured and does NOT touch
// Škoda/Nestlé/Zürich, but normalizeTextKey is a frozen contract surface with
// eight production consumers plus the web mirror, so applying it is a
// coordinated decision, not a drive-by. If you are here because this assertion
// failed, you did not break anything: you changed that decision. Invert the
// expectation, update tests/fixtures/company-key-corpus.json, and land it in
// lockstep with the web.
console.log('\n🧪 Testing verify-pipeline duplicate detection across alphabets...');
try {
  const tkTmp = mkdtempSync(join(tmpdir(), 'scope-verify-turkish-'));
  try {
    const tkReports = join(tkTmp, 'reports');
    mkdirSync(tkReports, { recursive: true });
    const tkTracker = join(tkTmp, 'applications.md');
    const tkEnv = { ...process.env, SCOPE_TRACKER: tkTracker, SCOPE_REPORTS: tkReports, SCOPE_DB: join(tkTmp, 'scope-test') };
    const tkReport = (company, role) =>
      `# Evaluación: ${company} — ${role}\n\n## Machine Summary\n\n\`\`\`yaml\ncompany: "${company}"\nrole: "${role}"\nscore: 4.0\n\`\`\`\n`;

    // Same employer, same role, two spellings a Turkish user types interchangeably.
    writeFileSync(join(tkReports, '001-istanbul-2026-02-01.md'), tkReport('İstanbul Tekstil', 'Yazılım Mühendisi'));
    writeFileSync(join(tkReports, '002-istanbul-2026-02-02.md'), tkReport('Istanbul Tekstil', 'Yazılım Mühendisi'));
    writeFileSync(tkTracker,
      '# Applications Tracker\n\n' +
      '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n' +
      '|---|------|---------|------|-------|--------|-----|--------|-------|\n' +
      '| 1 | 2026-02-01 | İstanbul Tekstil | Yazılım Mühendisi | 4.0/5 | Evaluated | ❌ | [1](reports/001-istanbul-2026-02-01.md) | ok |\n' +
      '| 2 | 2026-02-02 | Istanbul Tekstil | Yazılım Mühendisi | 4.0/5 | Evaluated | ❌ | [2](reports/002-istanbul-2026-02-02.md) | ok |\n');

    const tkOut = run(NODE, ['scripts/validation/verify-pipeline.mjs'], { env: tkEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    if (tkOut === null) {
      fail('verify-pipeline crashed on the Turkish dotted-I fixture');
    } else {
      // Check 2 reads the tracker's own Company column, where the two spellings
      // survive intact, so this is the one the dotted I blinds.
      // Decision changed 12-ago: the targeted fix landed, so the
      // tracker check now folds the dotted I and DOES catch the duplicate.
      // Left pinned in the opposite direction so a revert is loud.
      if (/Possible duplicates/.test(tkOut)) {
        pass('tracker dup check (Check 2) now folds the dotted I and catches the duplicate');
      } else {
        fail('dotted-I tracker duplicate no longer detected: the targeted fix regressed (see company-key-corpus.json)');
      }
      // …while Check 9 groups reports by the FILENAME slug, which is already
      // ASCII by the time a report is written, so it flags the very same pair.
      // The comment above `const normalizeKey = normalizeTextKey` promises the
      // two checks "can never disagree about whether two roles are the same".
      // They can, and here they do: sharing the function is not sharing the
      // INPUT. Pinned so the contradiction is visible in CI instead of living
      // only in a maintainer's notes.
      if (/Duplicate reports[^\n]*001-istanbul/.test(tkOut)) {
        pass('report dup check (Check 9) DOES flag the same pair — the two checks disagree, contrary to the guarantee written at its definition');
      } else {
        fail('Check 9 no longer flags the pair: the two checks now agree, so update the note at `const normalizeKey = normalizeTextKey`');
      }
    }
    // The control that makes the assertions above mean something: within one
    // spelling the tracker check must still fire, or "not detected" would prove
    // nothing about the alphabet and everything about a broken fixture.
    writeFileSync(tkTracker,
      '# Applications Tracker\n\n' +
      '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n' +
      '|---|------|---------|------|-------|--------|-----|--------|-------|\n' +
      '| 1 | 2026-02-01 | İstanbul Tekstil | Yazılım Mühendisi | 4.0/5 | Evaluated | ❌ | [1](reports/001-istanbul-2026-02-01.md) | ok |\n' +
      '| 2 | 2026-02-02 | İstanbul Tekstil | Yazılım Mühendisi | 4.0/5 | Evaluated | ❌ | [2](reports/002-istanbul-2026-02-02.md) | ok |\n');
    const tkCtl = run(NODE, ['scripts/validation/verify-pipeline.mjs'], { env: tkEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    if (tkCtl !== null && /Possible duplicates/.test(tkCtl)) {
      pass('same-spelling Turkish duplicate IS caught by Check 2 (control: the fixture exercises the real path)');
    } else {
      fail('control failed: two identical Turkish rows were not flagged, so the fixture proves nothing');
    }
  } finally {
    rmSync(tkTmp, { recursive: true, force: true });
  }
} catch (e) {
  fail(`verify-pipeline alphabet checks crashed: ${e.message}`);
}

// ── VERIFY-PIPELINE ORPHAN REFERENCE RESOLUTION (#1425 follow-up) ────────────
// Check 10 resolves "is this report referenced?" three ways. Two of them were
// wrong:
//   (a) a cell may carry SEVERAL links ("[901](…) / [902](…)" — a re-evaluation
//       keeping both reports on record). A single .match() sees only the first,
//       so every later link false-positives as an orphan.
//   (b) the row's own number was credited UNCONDITIONALLY. Row and report
//       numbers are independent counters that diverge in normal operation
//       (#1733), so a row that links elsewhere silently "references" an
//       unrelated report sharing its number, masking a real orphan.
console.log('\n🧪 Testing verify-pipeline orphan reference resolution (#1425 follow-up)');
try {
  const orTmp = mkdtempSync(join(tmpdir(), 'scope-verify-orphan-'));
  try {
    const orReports = join(orTmp, 'reports');
    mkdirSync(orReports, { recursive: true });
    const orTracker = join(orTmp, 'applications.md');
    const orEnv = { ...process.env, SCOPE_TRACKER: orTracker, SCOPE_REPORTS: orReports, SCOPE_DB: join(orTmp, 'scope-test') };
    const rpt = (company, role) =>
      `# Evaluación: ${company} — ${role}\n\n## Machine Summary\n\n\`\`\`yaml\ncompany: "${company}"\nrole: "${role}"\nscore: 3.1\n\`\`\`\n`;

    // 901 + 902: one posting evaluated twice; row 900 keeps BOTH on record.
    // 950: a genuine orphan whose number collides with row 950, which links 955.
    // 955: the report row 950 actually points at.
    // 970: referenced ONLY by the row-number fallback (its row carries no link).
    writeFileSync(join(orReports, '901-acme-2026-02-01.md'), rpt('Acme', 'Director of Platform'));
    writeFileSync(join(orReports, '902-acme-2026-02-09.md'), rpt('Acme', 'Director of Platform'));
    writeFileSync(join(orReports, '950-globex-2026-03-02.md'), rpt('Globex', 'QA Manager'));
    writeFileSync(join(orReports, '955-initech-2026-03-05.md'), rpt('Initech', 'Test Lead'));
    writeFileSync(join(orReports, '970-hooli-2026-03-06.md'), rpt('Hooli', 'Release Manager'));

    writeFileSync(orTracker,
      '# Applications Tracker\n\n' +
      '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n' +
      '|---|------|---------|------|-------|--------|-----|--------|-------|\n' +
      '| 900 | 2026-02-01 | Acme | Director of Platform | 3.1/5 | Evaluated | ❌ | ' +
        '[901](reports/901-acme-2026-02-01.md) / [902](reports/902-acme-2026-02-09.md) | re-eval |\n' +
      '| 950 | 2026-03-05 | Initech | Test Lead | 3.1/5 | Evaluated | ❌ | ' +
        '[955](reports/955-initech-2026-03-05.md) | row number collides with orphan report 950 |\n' +
      '| 970 | 2026-03-06 | Hooli | Release Manager | 3.1/5 | Evaluated | ❌ | — | legacy row, no markdown link |\n');

    const orOut = run(NODE, ['scripts/validation/verify-pipeline.mjs'], { env: orEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    if (orOut === null) {
      fail('verify-pipeline crashed on the orphan-reference fixture');
    } else {
      // (a) second link of a dual-link cell must NOT be an orphan.
      if (/Orphan report[^\n]*902-acme/.test(orOut)) {
        fail('dual-link cell: second link (902) falsely flagged as orphan — .match() sees only the first');
      } else {
        pass('dual-link report cell resolves BOTH links, not just the first (#1425 follow-up)');
      }
      if (/Orphan report[^\n]*901-acme/.test(orOut)) {
        fail('dual-link cell: first link (901) falsely flagged as orphan');
      } else {
        pass('dual-link report cell resolves its first link');
      }
      // (b) a row's own number must not mask an unrelated orphan sharing it.
      if (/Orphan report[^\n]*#950[^\n]*950-globex/.test(orOut)) {
        pass('row number does not mask an unrelated orphan sharing it (#1733 divergence)');
      } else {
        fail('orphan 950 masked by row 950, which links report 955 — row number credited unconditionally');
      }
      if (/Orphan report[^\n]*955-initech/.test(orOut)) {
        fail('linked report 955 falsely flagged as orphan');
      } else {
        pass('report referenced by a linking row is not flagged');
      }
      // A link-less row is the ONE case where the row number is still the only
      // signal. Report 970 exists on disk, so this assertion can genuinely fail
      // if the fallback is dropped.
      if (/Orphan report[^\n]*970-hooli/.test(orOut)) {
        fail('link-less legacy row lost its row-number fallback — report 970 flagged');
      } else {
        pass('link-less row still falls back to its own number');
      }
    }
  } finally {
    rmSync(orTmp, { recursive: true, force: true });
  }
} catch (e) {
  fail(`verify-pipeline orphan reference resolution crashed: ${e.message}`);
}

// ── VERIFY-PIPELINE DUPLICATE TRACKER NUMBER (#1704) ────────────
// A tracker # must be a unique row id. Two rows sharing a # is never
// legitimate (unlike Check 2's company+role dedup, which can false-positive
// on a genuine re-application) — verify-pipeline must flag it as an error.
console.log('\n🧪 Testing verify-pipeline duplicate tracker # check (#1704)...');
try {
  // A duplicate tracker number cannot exist any more: the database keys applications by tracker number, and an import
  // reassigns a colliding one (Task #839). Only the clean-fixture half of this check remains.
  // Clean fixture: no duplicate numbers — must pass green.
  const cleanTmp = mkdtempSync(join(tmpdir(), 'scope-verify-dupnum-clean-'));
  try {
    const cleanTracker = join(cleanTmp, 'applications.md');
    writeFileSync(cleanTracker,
      '# Applications Tracker\n\n' +
      '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n' +
      '|---|------|---------|------|-------|--------|-----|--------|-------|\n' +
      '| 1 | 2026-01-01 | Acme | Engineer | 4.0/5 | Evaluated | ❌ | — | — |\n' +
      '| 2 | 2026-01-02 | Globex | Analyst | 3.9/5 | Evaluated | ❌ | — | — |\n');
    const cleanReports = join(cleanTmp, 'reports');
    mkdirSync(cleanReports, { recursive: true });
    const cleanOut = run(NODE, ['scripts/validation/verify-pipeline.mjs'], { env: { ...process.env, SCOPE_TRACKER: cleanTracker, SCOPE_REPORTS: cleanReports, SCOPE_DB: join(cleanTmp, 'scope-test') }, stdio: ['pipe', 'pipe', 'pipe'] });
    if (cleanOut !== null && cleanOut.includes('No duplicate tracker numbers')) {
      pass('clean tracker with unique numbers passes the duplicate-number check');
    } else {
      fail('clean fixture did not pass the duplicate tracker number check');
    }
  } finally {
    rmSync(cleanTmp, { recursive: true, force: true });
  }
} catch (e) {
  fail(`verify-pipeline duplicate tracker number test crashed: ${e.message}`);
}

// ── A FRESH (NON-STALE) RESERVATION MUST SURVIVE VERIFY-PIPELINE ──
// ADR-0010 moved report-number reservations from NNN-RESERVED.md sentinel
// files into PostgreSQL test database's report_reservations table specifically because
// file-based sentinels caused a real incident: a git-committed sentinel's
// mtime is reset by every clone/checkout, so the old mtime-based GC in
// verify-pipeline.mjs's Check 8 kept re-flagging already-committed files as
// "stale" on unrelated runs (5 real, already-used report numbers were
// deleted this way during this migration's own development). The new GC
// (reserve-report-num.mjs's gcStaleReportReservations, shared by both the
// CLI and verify-pipeline.mjs's Check 8) is liveness-aware and uses an
// explicit created_at timestamp this code controls, not filesystem mtime —
// this test seeds one FRESH (non-stale, live-pid) reservation in an ISOLATED
// temp PostgreSQL test database (never the operational one — see REP-0020), runs
// verify-pipeline.mjs against that same isolated DB/tracker/reports fixture,
// and asserts the reservation survives (a genuinely stale one is expected to
// be GC'd; this guards against a live one being swept up too).
console.log('\n🧪 Testing a fresh report-number reservation survives verify-pipeline...');
try {
  const freshTmp = mkdtempSync(join(tmpdir(), 'scope-verify-fresh-reservation-'));
  try {
    const freshReports = join(freshTmp, 'reports');
    mkdirSync(freshReports, { recursive: true });
    const freshTracker = join(freshTmp, 'applications.md');
    writeFileSync(freshTracker,
      '# Applications Tracker\n\n' +
      '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n' +
      '|---|------|---------|------|-------|--------|-----|--------|-------|\n');
    const freshDbPath = join(freshTmp, 'scope-test');
    const freshEnv = { ...process.env, SCOPE_TRACKER: freshTracker, SCOPE_REPORTS: freshReports, SCOPE_DB: freshDbPath };

    const { openStore, claimNumber, getReservation } =
      await import(pathToFileURL(join(ROOT, 'lib', 'report-reservation-store.mjs')).href);
    const guardNum = 900_000_001; // astronomically unlikely to collide with any real report number
    const guardToken = `test-guard-${Date.now()}`;
    const seedConn = await openStore(freshDbPath);
    try {
      await claimNumber(seedConn, guardNum, { token: guardToken, pid: process.pid });
    } finally {
      await seedConn.close();
    }

    run(NODE, ['scripts/validation/verify-pipeline.mjs'], { env: freshEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    const checkConn = await openStore(freshDbPath);
    let stillThere = null;
    try {
      stillThere = await getReservation(checkConn, guardNum);
    } finally {
      await checkConn.close();
    }
    if (stillThere && stillThere.token === guardToken) {
      pass('a fresh, live-owned report-number reservation survives a verify-pipeline.mjs run');
    } else {
      fail('verify-pipeline.mjs GC\'d a fresh, live-owned report-number reservation — should only remove stale/dead ones');
    }
  } finally {
    rmSync(freshTmp, { recursive: true, force: true });
  }
} catch (e) {
  fail(`fresh reservation survival check crashed: ${e.message}`);
}
