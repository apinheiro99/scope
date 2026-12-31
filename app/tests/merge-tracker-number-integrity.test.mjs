// tests/merge-tracker-number-integrity.test.mjs — merge-tracker.mjs PDF-flag
// sync from data/pdf-index.tsv (#1429), report-number cross-company collision
// guard (#912), stale-number collision with a hidden existing row (#1704),
// and reserved-number fidelity (#1733).
//
// Extracted verbatim from test-all.mjs (Taiga SCOPE Story #2 / Task #14).
import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { pass, fail, run, rmSync, ROOT, NODE } from './helpers.mjs';

// ── MERGE-TRACKER PDF FLAG SYNC (#1429) ─────────────────────────
// generate-pdf.ts can run after the tracker row already exists. The
// gitignored data/pdf-index.tsv manifest is the source of truth that the row's
// PDF was generated, so merge-tracker should flip only matching ❌ cells to ✅.
console.log('\n🧪 Testing merge-tracker PDF flag sync from data/pdf-index.tsv (#1429)...');
try {
  const runPdfSyncFixture = (name, trackerRow, pdfIndex = null, additions = []) => {
    const tmp = mkdtempSync(join(tmpdir(), `scope-merge-pdf-${name}-`));
    mkdirSync(join(tmp, 'data'), { recursive: true });
    const additionsDir = join(tmp, 'additions');
    const tracker = join(tmp, 'data', 'applications.md');
    writeFileSync(tracker,
      '# Applications Tracker\n\n' +
      '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n' +
      '|---|------|---------|------|-------|--------|-----|--------|-------|\n' +
      trackerRow + '\n');
    if (pdfIndex !== null) writeFileSync(join(tmp, 'data', 'pdf-index.tsv'), pdfIndex);
    if (additions.length > 0) {
      mkdirSync(additionsDir, { recursive: true });
      for (const addition of additions) {
        writeFileSync(join(additionsDir, addition.name), addition.content);
      }
    }

    try {
    const result = run(NODE, ['src/tracker/merge.mjs'], {
      env: { ...process.env, SCOPE_TRACKER: tracker, SCOPE_ADDITIONS: additionsDir, SCOPE_DB: join(tmp, 'scope-test') },
    });
    const merged = readFileSync(tracker, 'utf-8');
    return { result, merged };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  };

  const matching = runPdfSyncFixture(
    'match',
    '| 7 | 2026-01-04 | Acme | Engineer | 4.2/5 | Evaluated | ❌ | [12](../reports/012-acme-2026-01-04.md) | ok |',
    '# report\tpdf\thtml\tformat\tdate\n' +
      '012\toutput/cv-acme.pdf\toutput/cv-acme.html\tletter\t2026-01-04\n',
  );
  if (matching.result !== null && matching.merged.includes('| ✅ | [12](../reports/012-acme-2026-01-04.md) |')) {
    pass('merge-tracker flips a stale ❌ PDF cell when pdf-index.tsv has the row report number');
  } else {
    fail('merge-tracker did not flip the matching PDF cell from ❌ to ✅');
  }

  const nonMatching = runPdfSyncFixture(
    'miss',
    '| 8 | 2026-01-05 | Globex | Analyst | 3.8/5 | Evaluated | ❌ | [22](../reports/022-globex-2026-01-05.md) | ok |',
    '# report\tpdf\thtml\tformat\tdate\n' +
      '023\toutput/cv-other.pdf\toutput/cv-other.html\tletter\t2026-01-05\n',
  );
  if (nonMatching.result !== null && nonMatching.merged.includes('| ❌ | [22](../reports/022-globex-2026-01-05.md) |')) {
    pass('merge-tracker leaves PDF ❌ when the report number is absent from pdf-index.tsv');
  } else {
    fail('merge-tracker produced a false-positive PDF sync for a missing report number');
  }

  const missingManifest = runPdfSyncFixture(
    'missing',
    '| 9 | 2026-01-06 | Initech | Manager | 3.9/5 | Evaluated | ❌ | [31](../reports/031-initech-2026-01-06.md) | ok |',
  );
  if (missingManifest.result !== null && missingManifest.merged.includes('| ❌ | [31](../reports/031-initech-2026-01-06.md) |')) {
    pass('merge-tracker runs successfully when data/pdf-index.tsv does not exist');
  } else {
    fail('merge-tracker crashed or changed the PDF cell when pdf-index.tsv was missing');
  }

  const newAddition = runPdfSyncFixture(
    'new-addition',
    '',
    '# report\tpdf\thtml\tformat\tdate\n' +
      '041\toutput/cv-umbrella.pdf\toutput/cv-umbrella.html\tletter\t2026-01-07\n',
    [{
      name: '001-umbrella.tsv',
      content: '1\t2026-01-07\tUmbrella\tEngineer\t4.1/5\tEvaluated\t❌\t[41](../reports/041-umbrella-2026-01-07.md)\tok\n',
    }],
  );
  if (newAddition.result !== null && newAddition.merged.includes('| 1 | 2026-01-07 | Umbrella | Engineer | 4.1/5 | Evaluated | ✅ | [41](../reports/041-umbrella-2026-01-07.md) | ok |')) {
    pass('merge-tracker applies pdf-index.tsv to a newly merged tracker row in the same run');
  } else {
    fail('merge-tracker left a newly merged row at ❌ despite a matching pdf-index.tsv entry');
  }

  // A re-evaluation REPLACES the row's report link, and the PDF flag describes
  // that report. Inheriting the old flag across the change carried the
  // superseded report's ✅ onto a report with no PDF: the row then claimed a
  // tailored CV exists, and the only PDF on disk belonged to the evaluation
  // that had just been superseded (#2594).
  const reevalRow = '| 3 | 2026-01-04 | Acme | Backend Engineer, Payments | 4.5/5 | Evaluated | ✅ | [1](../reports/001-acme-2026-01-04.md) | first |';
  const reevalTsv = (n) => ({
    name: `00${n}-acme.tsv`,
    content: `${n}\t2026-02-01\tAcme\tBackend Engineer, Payments\tEvaluated\t3.9/5\t❌\t[${n}](reports/00${n}-acme-2026-02-01.md)\tre-eval\n`,
  });

  const staleFlag = runPdfSyncFixture(
    'reeval-stale',
    reevalRow,
    '# report\tpdf\thtml\tformat\tdate\n1\toutput/acme-1.pdf\t\t\t2026-01-04\n',
    [reevalTsv(2)],
  );
  const staleRow = staleFlag.merged.split('\n').find((l) => l.startsWith('| 3 ')) || '';
  if (staleFlag.result !== null && /\[2\]/.test(staleRow) && staleRow.split('|')[7].trim() === '❌') {
    pass('a re-eval that changes the report clears a ✅ the new report has no PDF for (#2594)');
  } else {
    fail(`stale PDF flag survived a report change: ${staleRow.trim()}`);
  }

  // The `—`-to-`[2]` variant. extractReportNum returns null for `—`, so a guard
  // demanding BOTH sides be truthy fell straight back to duplicate.pdf and
  // inherited the stale ✅ exactly as before the fix. A `—` row carrying a ✅ is
  // ordinary — it is a tracker entry added before its evaluation (#2594 review).
  const dashRow = '| 4 | 2026-01-04 | Acme | Backend Engineer, Payments | 4.5/5 | Evaluated | ✅ | — | backfilled |';
  const dashFlag = runPdfSyncFixture(
    'reeval-dash',
    dashRow,
    '# report\tpdf\thtml\tformat\tdate\n',
    [reevalTsv(2)],
  );
  const dashResult = dashFlag.merged.split('\n').find((l) => l.startsWith('| 4 ')) || '';
  if (dashFlag.result !== null && /\[2\]/.test(dashResult) && dashResult.split('|')[7].trim() === '❌') {
    pass('a re-eval from a report-less (—) row clears the inherited ✅ too (#2594)');
  } else {
    fail(`stale PDF flag survived a —-to-[2] report change: ${dashResult.trim()}`);
  }

  const keptFlag = runPdfSyncFixture(
    'reeval-kept',
    reevalRow,
    '# report\tpdf\thtml\tformat\tdate\n1\toutput/acme-1.pdf\t\t\t2026-01-04\n2\toutput/acme-2.pdf\t\t\t2026-02-01\n',
    [reevalTsv(2)],
  );
  const keptRow = keptFlag.merged.split('\n').find((l) => l.startsWith('| 3 ')) || '';
  if (keptFlag.result !== null && /\[2\]/.test(keptRow) && keptRow.split('|')[7].trim() === '✅') {
    pass('a re-eval keeps ✅ when the NEW report does have a generated PDF (#2594)');
  } else {
    fail(`re-eval wrongly cleared a valid PDF flag: ${keptRow.trim()}`);
  }
} catch (e) {
  fail(`merge-tracker PDF flag sync test crashed: ${e.message}`);
}

// ── MERGE-TRACKER REPORT-NUMBER COLLISION (#912) ─────────────────
// The report-number dedup check was not company-guarded: a TSV for NewCo
// with report [1] would find the existing tracker row [1] for OtherCo and
// update it in-place instead of appending NewCo as a new row.
console.log('\n🧪 Testing merge-tracker report-number cross-company collision (#912)...');
try {
  const col912Tmp = mkdtempSync(join(tmpdir(), 'scope-merge-912-'));
  try {
    mkdirSync(join(col912Tmp, 'data'));
    mkdirSync(join(col912Tmp, 'reports'));
    const col912Additions = join(col912Tmp, 'additions');
    mkdirSync(col912Additions);

    const col912Tracker = join(col912Tmp, 'data', 'applications.md');
    writeFileSync(col912Tracker,
      '# Applications Tracker\n\n' +
      '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n' +
      '|---|------|---------|------|-------|--------|-----|--------|-------|\n' +
      '| 1 | 2026-01-01 | OtherCo | Staff Engineer | 4.0/5 | Evaluated | ❌ | [1](../reports/001-otherco-2026-01-01.md) | original |\n');
    writeFileSync(join(col912Tmp, 'reports', '001-otherco-2026-01-01.md'), '# fixture\n');
    writeFileSync(join(col912Tmp, 'reports', '001-newco-2026-01-05.md'), '# fixture\n');

    // NewCo TSV also carries report number [1] — cross-company collision
    writeFileSync(join(col912Additions, '001-newco.tsv'),
      '1\t2026-01-05\tNewCo\tNew Role\tEvaluated\t2.7/5\t❌\t[1](reports/001-newco-2026-01-05.md)\tcollision\n');

    const col912Result = run(NODE, ['src/tracker/merge.mjs'], {
      env: { ...process.env, SCOPE_TRACKER: col912Tracker, SCOPE_ADDITIONS: col912Additions, SCOPE_DB: join(col912Tmp, 'scope-test') },
    });
    if (col912Result === null) {
      fail('merge-tracker crashed during report-number collision test (#912)');
    } else {
      const col912Merged = readFileSync(col912Tracker, 'utf-8');
      const col912Rows = col912Merged.split('\n').filter(l => l.startsWith('| ') && !l.startsWith('| #') && !l.startsWith('|---'));
      const expectedOtherCoRow = '| 1 | 2026-01-01 | OtherCo | Staff Engineer | 4.0/5 | Evaluated | ❌ | [1](../reports/001-otherco-2026-01-01.md) | original |';

      if (col912Rows.length === 2) {
        pass('report-number collision (#912): merged tracker has exactly 2 rows');
      } else {
        fail(`report-number collision (#912): expected 2 rows, got ${col912Rows.length}`);
      }

      if (col912Rows.some(r => r.trim() === expectedOtherCoRow.trim())) {
        pass('report-number collision (#912): existing OtherCo row left untouched (exact match)');
      } else {
        fail('report-number collision (#912): OtherCo row was overwritten by NewCo addition');
      }

      const expectedNewCoRow = '| 2 | 2026-01-05 | NewCo | New Role | 2.7/5 | Evaluated | ❌ | [1](../reports/001-newco-2026-01-05.md) | collision |';
      if (col912Rows.some(r => r.trim() === expectedNewCoRow.trim())) {
        pass('report-number collision (#912): NewCo appended as a new entry with correct data');
      } else {
        fail('report-number collision (#912): NewCo entry was swallowed or has incorrect data');
      }
    }
  } finally {
    rmSync(col912Tmp, { recursive: true, force: true });
  }
} catch (e) {
  fail(`merge-tracker report-number collision test crashed: ${e.message}`);
}

// ── MERGE-TRACKER STALE-NUMBER COLLISION WITH AN EXISTING ROW (#1704) ────
// Different from the #912 test above: that one is a same-run collision where
// the incoming TSV's num equals an EXISTING row's num (addition.num <= maxNum,
// already handled by the old ++maxNum fallback). This one exercises the actual
// #1704 gap: an existing row's number is invisible to the plain maxNum scan
// (merge-tracker's own header/separator-skip heuristic excludes any row whose
// company/role text happens to contain "Empresa" or "---" — a real Spanish-
// market company name is a realistic trigger), so the naive
// `addition.num > maxNum` check trusted a colliding number as free. The fix
// builds a Set of every number actually on the tracker (independent of that
// heuristic) and refuses to trust a number already in it.
console.log('\n🧪 Testing merge-tracker stale-number collision with a hidden existing row (#1704)...');
try {
  const staleNumTmp = mkdtempSync(join(tmpdir(), 'scope-merge-1704-'));
  try {
    mkdirSync(join(staleNumTmp, 'data'));
    const staleNumAdditions = join(staleNumTmp, 'additions');
    mkdirSync(staleNumAdditions);

    const staleNumTracker = join(staleNumTmp, 'data', 'applications.md');
    // Row #9's company text contains "Empresa" — merge-tracker's existingApps
    // loop skips this line entirely (the same heuristic it uses to skip the
    // Spanish-locale header row), so its number is NOT counted toward the old
    // plain maxNum scan.
    writeFileSync(staleNumTracker,
      '# Applications Tracker\n\n' +
      '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n' +
      '|---|------|---------|------|-------|--------|-----|--------|-------|\n' +
      '| 9 | 2026-01-02 | Empresa Digital SA | Analyst | 3.5/5 | Evaluated | ❌ | — | original |\n');

    // Stale TSV for an unrelated company also embeds num=9 — numerically
    // "ahead" of the naive maxNum(0) computed from the hidden row, but already
    // used.
    writeFileSync(join(staleNumAdditions, '001-newco.tsv'),
      '9\t2026-01-10\tNewCo\tFresh Role\tEvaluated\t2.9/5\t❌\t—\tstale number\n');

    const staleNumResult = run(NODE, ['src/tracker/merge.mjs'], {
      env: { ...process.env, SCOPE_TRACKER: staleNumTracker, SCOPE_ADDITIONS: staleNumAdditions, SCOPE_DB: join(staleNumTmp, 'scope-test') },
    });
    if (staleNumResult === null) {
      fail('merge-tracker crashed during stale-number collision test (#1704)');
    } else {
      const staleNumMerged = readFileSync(staleNumTracker, 'utf-8');
      const staleNumRows = staleNumMerged.split('\n').filter(l => l.startsWith('| ') && !l.startsWith('| #') && !l.startsWith('|---'));

      if (staleNumRows.length === 2) {
        pass('stale-number collision (#1704): merged tracker has exactly 2 rows');
      } else {
        fail(`stale-number collision (#1704): expected 2 rows, got ${staleNumRows.length}`);
      }

      const numsUsed = staleNumRows.map(r => parseInt(r.split('|')[1].trim(), 10));
      if (new Set(numsUsed).size === numsUsed.length) {
        pass('stale-number collision (#1704): no two rows share a tracker number');
      } else {
        fail(`stale-number collision (#1704): duplicate tracker number produced — ${numsUsed.join(', ')}`);
      }

      if (staleNumRows.some(r => r.includes('Empresa Digital SA') && /^\| 9 \|/.test(r))) {
        pass('stale-number collision (#1704): hidden existing row #9 (Empresa Digital SA) untouched');
      } else {
        fail(`stale-number collision (#1704): existing #9 row was overwritten\n${staleNumMerged}`);
      }

      if (staleNumRows.some(r => r.includes('NewCo') && !/^\| 9 \|/.test(r))) {
        pass('stale-number collision (#1704): NewCo bumped to a truly free number instead of reusing #9');
      } else {
        fail(`stale-number collision (#1704): NewCo was not bumped off the colliding number\n${staleNumMerged}`);
      }
    }
  } finally {
    rmSync(staleNumTmp, { recursive: true, force: true });
  }
} catch (e) {
  fail(`merge-tracker stale-number collision test crashed: ${e.message}`);
}

// ── MERGE-TRACKER RESERVED-NUMBER FIDELITY (#1733) ──────────────
// Parallel workers may reserve numbers in order but finish out of order. A
// free reserved number remains valid even when a later number has already
// reached the tracker; merge-tracker must preserve it, and only renumber on a
// real collision (with a visible warning).
console.log('\n🧪 Testing merge-tracker reserved-number fidelity (#1733)...');
try {
  const reservedTmp = mkdtempSync(join(tmpdir(), 'scope-merge-reserved-'));
  try {
    mkdirSync(join(reservedTmp, 'data'));
    const reservedAdditions = join(reservedTmp, 'additions');
    mkdirSync(reservedAdditions);
    const reservedTracker = join(reservedTmp, 'data', 'applications.md');
    writeFileSync(reservedTracker,
      '# Applications Tracker\n\n' +
      '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n' +
      '|---|------|---------|------|-------|--------|-----|--------|-------|\n' +
      '| 10 | 2026-01-10 | LaterCo | Engineer | 4.0/5 | Evaluated | ❌ | — | finished first |\n');

    writeFileSync(join(reservedAdditions, '005-early.tsv'),
      '5\t2026-01-05\tEarlyCo\tEngineer\tEvaluated\t4.1/5\t❌\t[5](reports/005-early-2026-01-05.md)\treserved first\n');
    const preserveResult = run(NODE, ['src/tracker/merge.mjs'], {
      env: { ...process.env, SCOPE_TRACKER: reservedTracker, SCOPE_ADDITIONS: reservedAdditions, SCOPE_DB: join(reservedTmp, 'scope-test') },
    });
    const afterPreserve = readFileSync(reservedTracker, 'utf-8');
    if (preserveResult !== null && /^\| 5 \|[^\n]*\| EarlyCo \|/m.test(afterPreserve)) {
      pass('merge-tracker preserves a free reserved ID below the current maximum');
    } else {
      fail(`merge-tracker renumbered a free reserved ID\n${afterPreserve}`);
    }

    writeFileSync(join(reservedAdditions, '005-collision.tsv'),
      '5\t2026-01-11\tCollisionCo\tAnalyst\tEvaluated\t3.8/5\t❌\t—\tstale reservation\n');
    const collisionResult = spawnSync(NODE, [join(ROOT, 'src/tracker/merge.mjs')], {
      cwd: ROOT,
      encoding: 'utf-8',
      env: { ...process.env, SCOPE_TRACKER: reservedTracker, SCOPE_ADDITIONS: reservedAdditions, SCOPE_DB: join(reservedTmp, 'scope-test') },
    });
    const afterCollision = readFileSync(reservedTracker, 'utf-8');
    const collisionOutput = `${collisionResult.stdout || ''}\n${collisionResult.stderr || ''}`;
    if (collisionResult.status === 0
        && /^\| 11 \|[^\n]*\| CollisionCo \|/m.test(afterCollision)
        && /#5[^\n]*(?:already|collision)[^\n]*#11/i.test(collisionOutput)) {
      pass('merge-tracker renumbers only a real collision and warns with both IDs');
    } else {
      fail(`merge-tracker collision fallback was not loud and deterministic\n${collisionOutput}\n${afterCollision}`);
    }
  } finally {
    rmSync(reservedTmp, { recursive: true, force: true });
  }
} catch (e) {
  fail(`merge-tracker reserved-number fidelity test crashed: ${e.message}`);
}

