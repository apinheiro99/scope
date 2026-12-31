// tests/merge-tracker-dedup-heuristics.test.mjs — dedup blindness from `---`/
// "Empresa" in a data row (#2265), merge-tracker req/job-number dedup guard
// (#1524), and merge-tracker concurrent writes (#781 follow-up).
//
// Extracted verbatim from test-all.mjs (Taiga SCOPE Story #2 / Task #14).
import { execFileSync, spawn } from 'child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { pathToFileURL } from 'url';
import { pass, fail, warn, run, rmSync, ROOT, NODE } from './helpers.mjs';

// ── DEDUP BLINDNESS FROM `---` / "Empresa" IN A DATA ROW (#2265) ─────────
// Readers recognized the markdown separator row with `line.includes('---')`,
// which also matched any DATA row whose free text contained three hyphens — a
// URL slug like `Senior-Engineer---Platform-Team`, an em dash typed as
// `---` — or, via the sibling `.includes('Empresa')` guard, a Spanish-market
// company name. Such a row never reached `existingApps`, so it was invisible to
// duplicate detection: re-evaluating that exact role appended a second row
// instead of updating the first in place.
//
// #1704 fixed the NUMBERING half of this (the separate usedNumbers pass, so the
// hidden row's number is never reissued) and deliberately left `existingApps`
// alone. This covers the dedup half, and pins the row-format check that shares
// the same heuristic.
console.log('\n🧪 Testing dedup blindness from `---` / "Empresa" in a data row...');
try {
  const hyphenTmp = mkdtempSync(join(tmpdir(), 'scope-dedup-hyphen-'));
  try {
    const hData = join(hyphenTmp, 'data');
    const hReports = join(hyphenTmp, 'reports');
    const hAdditions = join(hyphenTmp, 'additions');
    mkdirSync(hData);
    mkdirSync(hReports);
    mkdirSync(hAdditions);

    const hTracker = join(hData, 'applications.md');
    const hHeader =
      '# Applications Tracker\n\n' +
      '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n' +
      '|---|------|---------|------|-------|--------|-----|--------|-------|\n';
    // Row #2 hides behind `---` (URL slug); row #1 hides behind "Empresa"
    // (a Spanish company name). Both must be visible to dedup.
    const hRows =
      '| 2 | 2026-01-05 | Acme Corp | Director, Data Platform | 4.3/5 | Evaluated | ❌ | ' +
      '[2](../reports/002-acme-corp-2026-01-05.md) | URL slug says Senior-Engineer---Platform-Team. |\n' +
      '| 1 | 2026-01-05 | Empresa Ejemplo | Data Lead | 3.9/5 | Evaluated | ❌ | ' +
      '[1](../reports/001-empresa-ejemplo-2026-01-05.md) | Madrid hybrid. |\n';
    writeFileSync(hTracker, hHeader + hRows);
    for (const r of ['002-acme-corp-2026-01-05.md', '001-empresa-ejemplo-2026-01-05.md']) {
      writeFileSync(join(hReports, r), '# fixture\n');
    }

    // Re-evaluation of BOTH existing roles at a higher score. Correct behavior
    // is two in-place updates and zero new rows.
    writeFileSync(join(hAdditions, '002-acme-corp.tsv'),
      '2\t2026-01-06\tAcme Corp\tDirector, Data Platform\tEvaluated\t4.8/5\t❌\t' +
      '[2](reports/002-acme-corp-2026-01-05.md)\tre-evaluated after JD update\n');
    writeFileSync(join(hAdditions, '001-empresa-ejemplo.tsv'),
      '1\t2026-01-06\tEmpresa Ejemplo\tData Lead\tEvaluated\t4.1/5\t❌\t' +
      '[1](reports/001-empresa-ejemplo-2026-01-05.md)\tre-evaluated after JD update\n');

    const hOut = run(NODE, ['src/tracker/merge.mjs'], {
      env: { ...process.env, SCOPE_TRACKER: hTracker, SCOPE_ADDITIONS: hAdditions, SCOPE_DB: join(hyphenTmp, 'scope-test') },
    });

    if (hOut === null) {
      fail('merge-tracker crashed on the `---`/"Empresa" fixture');
    } else {
      if (/Existing: 2 entries/.test(hOut)) {
        pass('rows containing `---` and "Empresa" are both visible to merge-tracker');
      } else {
        fail(`merge-tracker did not see both rows — expected "Existing: 2 entries", got: ${hOut.split('\n').find(l => l.includes('Existing:')) || '(none)'}`);
      }

      const hMerged = readFileSync(hTracker, 'utf-8');
      const hDataRows = hMerged.split('\n').filter(l => /^\|\s*\d+\s*\|/.test(l));

      if (hDataRows.length === 2) {
        pass('re-evaluating a `---`/"Empresa" row updates in place, no duplicate row appended');
      } else {
        fail(`expected 2 rows after two in-place updates, got ${hDataRows.length}`);
      }

      if (/4\.8\/5/.test(hMerged) && /4\.1\/5/.test(hMerged)) {
        pass('both re-evaluated scores landed on the existing rows');
      } else {
        fail('re-evaluated scores did not reach the existing rows');
      }

      // The separator row must still be found, or new rows land in the wrong
      // place (or nowhere) — the structural match has to keep working.
      if (hMerged.includes('|---|------|')) {
        pass('table separator row survives the merge intact');
      } else {
        fail('table separator row was consumed or rewritten');
      }
    }

    // verify-pipeline's malformed-row checks (a short row containing `---`, a row with an exact Empresa/Company cell) can no
    // longer be exercised through the tracker: verify-pipeline reads the table rendered from the database, which never
    // contains a malformed row (an import normalizes them, Task #839).

    // A FULLY localized header must map through the alias table, not fall back
    // to LEGACY_COLMAP (#2274). On a plain 9-column table the fallback happens
    // to line up and hides the bug; with a Location column inserted, the Score
    // cell is read from Location instead — an ES tracker scored "Remote".
    const trackerParse = await import(pathToFileURL(join(ROOT, 'src/tracker/parse.mjs')).href);
    const esHeader = '| # | Fecha | Empresa | Puesto | Location | Score | Status | PDF | Report | Notes |';
    const esMap = trackerParse.detectColumns([esHeader]);
    if (esMap && esMap.score === 6 && esMap.company === 3 && esMap.role === 4 && esMap.location === 5) {
      pass('a fully localized header maps through the alias table (#2274)');
    } else {
      fail(`localized header did not map: ${JSON.stringify(esMap)}`);
    }

    // The two readers must agree on every shape, or validation skips as
    // furniture what column detection cannot parse.
    const headerShapes = [
      ['| # | Date | Company | Role | Score | Status | PDF | Report | Notes |', true],
      ['| # | Date | Company | Role | Location | Score | Status | PDF | Report | Notes |', true],
      ['| # | Fecha | Empresa | Puesto | Score | Status | PDF | Report | Notes |', true],
      [esHeader, true],
      ['| 4 | 2026-01-05 | Company | Short Row |', false],
      ['| 5 | 2026-01-05 | Empresa | Also Short |', false],
      ['| 6 | 2026-01-05 | Acme Corp | Director | 4.0/5 | Evaluated | ❌ | — | note |', false],
      ['|---|------|---------|------|-------|--------|-----|--------|-------|', false],
    ];
    const disagreements = headerShapes.filter(([line, expected]) => {
      const isHeader = trackerParse.isHeaderRow(line);
      const detects = trackerParse.detectColumns([line]) !== null;
      return isHeader !== detects || isHeader !== expected;
    });
    if (disagreements.length === 0) {
      pass('isHeaderRow and detectColumns agree on every header shape');
    } else {
      fail(`isHeaderRow/detectColumns disagree on: ${disagreements.map(d => d[0].slice(0, 40)).join(' | ')}`);
    }
  } finally {
    rmSync(hyphenTmp, { recursive: true, force: true });
  }
} catch (e) {
  fail(`dedup blindness test crashed: ${e.message}`);
}

// ── MERGE-TRACKER REQ/JOB-NUMBER DEDUP GUARD (#1524) ─────────────────────
// Tier-3 dedup (company + fuzzy role match) had no req/job-number awareness:
// two distinct postings at the same company with similarly-worded titles were
// silently collapsed into one row whenever a req/job number in the Notes
// column was the only thing distinguishing them. Covers: (a) same-looking
// titles + different req numbers → NOT a duplicate, (b) same-looking titles +
// same req number → still a duplicate, (c) no req number on either side →
// existing fuzzy-match behavior unchanged, (d) req number on only one side →
// falls back to fuzzy-match behavior (can't prove a mismatch without both).
console.log('\n🧪 Testing merge-tracker req/job-number dedup guard (#1524)...');
try {
  const reqTmp = mkdtempSync(join(tmpdir(), 'scope-merge-1524-'));
  try {
    mkdirSync(join(reqTmp, 'data'));
    mkdirSync(join(reqTmp, 'reports'));
    const reqAdditions = join(reqTmp, 'additions');
    mkdirSync(reqAdditions);
    const reqTracker = join(reqTmp, 'data', 'applications.md');
    writeFileSync(reqTracker,
      '# Applications Tracker\n\n' +
      '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n' +
      '|---|------|---------|------|-------|--------|-----|--------|-------|\n' +
      '| 1 | 2026-01-01 | Fabrikam | Learning Development Designer III | 3.8/5 | Evaluated | ❌ | [1](../reports/001-fabrikam-2026-01-01.md) | Req R_1000001 |\n' +
      '| 2 | 2026-01-01 | Fabrikam | Curriculum Program Coordinator | 3.5/5 | Evaluated | ❌ | [2](../reports/002-fabrikam-2026-01-01.md) | no req number here |\n' +
      '| 3 | 2026-01-01 | Northwind | Operations Analyst | 3.6/5 | Evaluated | ❌ | [3](../reports/003-northwind-2026-01-01.md) | Job 2026-55501 |\n');
    for (const n of [
      '001-fabrikam-2026-01-01', '002-fabrikam-2026-01-01', '003-northwind-2026-01-01',
      '004-fabrikam-2026-01-02', '005-fabrikam-2026-01-02', '006-fabrikam-2026-01-02', '007-northwind-2026-01-02',
    ]) {
      writeFileSync(join(reqTmp, 'reports', `${n}.md`), '# fixture\n');
    }

    // (a) Same-looking title, DIFFERENT req number → must NOT be treated as a duplicate.
    writeFileSync(join(reqAdditions, '004-fabrikam.tsv'),
      '4\t2026-01-02\tFabrikam\tLearning Development Curriculum Designer\tEvaluated\t4.5/5\t❌\t[4](reports/004-fabrikam-2026-01-02.md)\tReq R_1000002 — distinct posting (#1524)\n');
    // (b) Same-looking title, SAME req number → still a duplicate (lower score → skipped, row untouched).
    writeFileSync(join(reqAdditions, '005-fabrikam.tsv'),
      '5\t2026-01-02\tFabrikam\tLearning Development Designer III (Repost)\tEvaluated\t3.0/5\t❌\t[5](reports/005-fabrikam-2026-01-02.md)\tReq R_1000001 — same posting repost\n');
    // (c) No req number on either side → existing fuzzy-match behavior unchanged (still deduped).
    writeFileSync(join(reqAdditions, '006-fabrikam.tsv'),
      '6\t2026-01-02\tFabrikam\tCurriculum Program Coordinator II\tEvaluated\t3.9/5\t❌\t[6](reports/006-fabrikam-2026-01-02.md)\tno req number, higher score\n');
    // (d) Req number on only one side → can't prove a mismatch, falls back to fuzzy-match (still deduped).
    writeFileSync(join(reqAdditions, '007-northwind.tsv'),
      '7\t2026-01-02\tNorthwind\tOperations Analyst\tEvaluated\t3.2/5\t❌\t[7](reports/007-northwind-2026-01-02.md)\tno req number on this side\n');

    const reqResult = run(NODE, ['src/tracker/merge.mjs'], { env: { ...process.env, SCOPE_TRACKER: reqTracker, SCOPE_ADDITIONS: reqAdditions, SCOPE_DB: join(reqTmp, 'scope-test') } });
    if (reqResult === null) {
      fail('merge-tracker.mjs crashed during req/job-number dedup guard test (#1524)');
    } else {
      const reqMerged = readFileSync(reqTracker, 'utf-8');
      const reqRows = reqMerged.split('\n').filter(l => l.startsWith('| ') && !l.startsWith('| #') && !l.startsWith('|---'));

      // (a) Different req numbers: distinct posting added as a NEW row, existing #1 left untouched.
      const distinctRow = reqRows.find(r => r.includes('Learning Development Curriculum Designer'));
      const originalRow1 = reqRows.find(r => r.includes('Learning Development Designer III') && !r.includes('(Repost)') && !r.includes('Curriculum Designer'));
      if (distinctRow && originalRow1 && originalRow1.includes('3.8/5') && originalRow1.includes('R_1000001')) {
        pass('(#1524a) different req numbers on similar titles → NOT deduped, both rows present');
      } else {
        fail('(#1524a) different req numbers on similar titles were incorrectly deduped');
      }

      // (b) Same req number: still recognized as a duplicate — no separate "(Repost)" row,
      // and since the new score (3.0) is lower than the existing (3.8), the existing row is left as-is.
      const repostRow = reqRows.find(r => r.includes('(Repost)'));
      if (!repostRow && originalRow1 && originalRow1.includes('3.8/5')) {
        pass('(#1524b) same req number on similar titles → still deduped (skipped, lower score)');
      } else {
        fail('(#1524b) same req number should have been deduped away, not added as a new row');
      }

      // (c) No req number on either side: existing fuzzy-match-only behavior preserved — deduped and
      // updated in place (higher score), not appended as a new row.
      const coordinatorRows = reqRows.filter(r => r.includes('Curriculum Program Coordinator'));
      if (coordinatorRows.length === 1 && coordinatorRows[0].includes('3.9/5')) {
        pass('(#1524c) no req number on either side → fuzzy-match behavior unchanged (updated in place)');
      } else {
        fail(`(#1524c) fuzzy-match-only behavior regressed: expected 1 'Curriculum Program Coordinator' row at 3.9/5, got ${coordinatorRows.length}`);
      }

      // (d) Req number on only one side (existing row has "Job 2026-55501", addition has none):
      // can't prove a mismatch without both numbers, so falls back to fuzzy match → still deduped
      // into exactly one row. The addition's score (3.2) is lower than the existing (3.6), so the
      // existing row is left as-is rather than updated.
      const opsAnalystRows = reqRows.filter(r => r.includes('Operations Analyst'));
      if (opsAnalystRows.length === 1 && opsAnalystRows[0].includes('3.6/5')) {
        pass('(#1524d) req number on only one side → falls back to fuzzy match, still deduped');
      } else {
        fail(`(#1524d) one-sided req number should fall back to fuzzy match: expected 1 'Operations Analyst' row at 3.6/5, got ${opsAnalystRows.length}`);
      }
    }
  } finally {
    rmSync(reqTmp, { recursive: true, force: true });
  }
} catch (e) {
  fail(`merge-tracker req/job-number dedup guard test crashed: ${e.message}`);
}

// ── MERGE-TRACKER CONCURRENT WRITES (#781 follow-up) ─────────────────────
// Report-number reservation is atomic now (#803), but tracker merges are a
// separate read/modify/write step. If two merge-tracker processes read the same
// old applications.md snapshot and then write back independently, one process
// can erase the row added by the other. This fixture gives each process a
// different additions dir and pauses the first process after it has read the
// tracker, making the old race deterministic.
console.log('\n🧪 Testing merge-tracker concurrent writes...');
try {
  let retries = 1;
  while (retries >= 0) {
    const mergeTmp = mkdtempSync(join(tmpdir(), 'scope-merge-lock-'));
    /**
     * Spawn one isolated `merge-tracker.mjs` process against the temporary fixture.
     *
     * Each spawned process receives the same tracker path and lock path but a
     * different additions directory. Without serialization, both processes can
     * read the same old tracker and the later write can lose the other row. The
     * first worker also sends an IPC readiness message after reading the tracker
     * and before its test hold, which lets the test launch the second worker at
     * the exact old race point instead of relying on scheduler timing.
     *
     * @param {string} additionsDir - Directory containing this process's TSV row.
     * @param {number} [holdMs=0] - Optional post-read delay injected into the merge.
     * @returns {{ready: Promise<void>, result: Promise<{code:number|null,stdout:string,stderr:string}>}}
     * Worker readiness and final process result promises.
     */
    function spawnMerge(additionsDir, holdMs = 0) {
      let markReady;
      let readyMarked = false;
      const ready = new Promise(resolve => { markReady = resolve; });
      const result = new Promise(resolve => {
        const child = spawn(NODE, ['src/tracker/merge.mjs'], {
          cwd: ROOT,
          env: {
            ...process.env,
            SCOPE_TRACKER: join(mergeTmp, 'data', 'applications.md'),
            SCOPE_ADDITIONS: additionsDir,
            SCOPE_DB: join(mergeTmp, 'scope-test'),
            SCOPE_TRACKER_LOCK: join(mergeTmp, 'scope-merge-tracker-fixture.lock'),
            SCOPE_MERGE_HOLD_MS: String(holdMs),
            SCOPE_MERGE_READY_IPC: '1',
          },
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        });
        let stdout = '';
        let stderr = '';
        const resolveReady = () => {
          if (readyMarked) return;
          readyMarked = true;
          markReady();
        };
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.on('message', msg => {
          if (msg?.type === 'merge-tracker-ready') resolveReady();
        });
        child.on('error', err => {
          resolveReady();
          resolve({ code: -1, stdout, stderr: String(err) });
        });
        child.on('close', code => {
          resolveReady();
          resolve({ code, stdout, stderr });
        });
      });
      return { ready, result };
    }

    /**
     * Fail fast when a worker never reaches the deterministic race checkpoint.
     *
     * A missing readiness signal would otherwise hang the test suite. Timing out
     * turns that broken test contract into a normal assertion failure with a clear
     * message.
     *
     * @param {Promise<void>} ready - Worker readiness promise.
     * @param {number} timeoutMs - Maximum milliseconds to wait.
     * @returns {Promise<void>} Resolves when ready arrives before the timeout.
     */
    function waitForReady(ready, timeoutMs) {
      return Promise.race([
        ready,
        new Promise((_, reject) => setTimeout(() => reject(new Error('merge worker did not signal readiness')), timeoutMs)),
      ]);
    }

    try {
      mkdirSync(join(mergeTmp, 'data'));
      mkdirSync(join(mergeTmp, 'reports'));
      const additionsA = join(mergeTmp, 'additions-a');
      const additionsB = join(mergeTmp, 'additions-b');
      mkdirSync(additionsA);
      mkdirSync(additionsB);

      writeFileSync(join(mergeTmp, 'data', 'applications.md'),
        '# Applications Tracker\n\n' +
        '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n' +
        '|---|------|---------|------|-------|--------|-----|--------|-------|\n');
      writeFileSync(join(mergeTmp, 'reports', '010-alpha-2026-01-07.md'), '# fixture\n');
      writeFileSync(join(mergeTmp, 'reports', '011-beta-2026-01-07.md'), '# fixture\n');
      writeFileSync(join(additionsA, '010-alpha.tsv'),
        '10\t2026-01-07\tAlpha\tPlatform Engineer\tEvaluated\t4.1/5\t❌\t[10](reports/010-alpha-2026-01-07.md)\tfirst concurrent merge\n');
      writeFileSync(join(additionsB, '011-beta.tsv'),
        '11\t2026-01-07\tBeta\tData Engineer\tEvaluated\t4.2/5\t❌\t[11](reports/011-beta-2026-01-07.md)\tsecond concurrent merge\n');

      const first = spawnMerge(additionsA, 350);
      await waitForReady(first.ready, 10_000); // Widen to 10s
      const second = spawnMerge(additionsB, 0);
      const [firstResult, secondResult] = await Promise.all([first.result, second.result]);

      if (firstResult.code === 0 && secondResult.code === 0) {
        pass('concurrent merge processes both exited successfully');
      } else {
        throw new Error(`concurrent merge process failed: first=${firstResult.code} second=${secondResult.code} stderr=${firstResult.stderr || secondResult.stderr}`);
      }

      const merged = readFileSync(join(mergeTmp, 'data', 'applications.md'), 'utf-8');
      if (merged.includes('Alpha') && merged.includes('Beta')) {
        pass('concurrent tracker merges preserve rows from both processes');
      } else {
        throw new Error(`concurrent tracker merge lost a row: ${merged}`);
      }
      break;
    } catch (e) {
      if (retries > 0) {
        warn(`merge-tracker concurrent write test flaked (${e.message}). Retrying once...`);
        retries -= 1;
      } else {
        fail(`merge-tracker concurrent write test crashed: ${e.message}`);
        break;
      }
    } finally {
      rmSync(mergeTmp, { recursive: true, force: true });
    }
  }
} catch (e) {
  fail(`merge-tracker concurrent write test crashed: ${e.message}`);
}
