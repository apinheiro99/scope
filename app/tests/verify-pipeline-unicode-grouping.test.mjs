// tests/verify-pipeline-unicode-grouping.test.mjs — verify-pipeline's non-Latin
// grouping keys (#2393), dedup-tracker's row-rebuild notes preservation,
// shared tracker-utils rebuildRow()/tracker-parse column-mapping unit tests,
// find.ts pipeline identity lookup, and dedup-tracker with an inserted
// Location column.
//
// Extracted verbatim from test-all.mjs (Taiga SCOPE Story #2 / Task #14).
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { pathToFileURL } from 'url';
import { pass, fail, run, rmSync, ROOT, NODE } from './helpers.mjs';

// ── VERIFY-PIPELINE GROUPING KEYS: NON-LATIN COMPANIES AND ROLES (#2393) ──
// Same root cause as the blind-via key above, one layer up. verify-pipeline
// keyed Check 2 (duplicate tracker rows), Check 9 (duplicate report files) and
// Check 11 (Via channels) by stripping [^a-z0-9], which erases CJK outright.
// On a Japanese pipeline every company AND every role keyed to '', so unrelated
// rows were reported as one "possible duplicates" cluster and the real signal
// drowned — while Check 11 saw every non-Latin agency as 'direct' and never
// fired. Controls: genuine same-company+same-role pairs must still be flagged.
console.log('\n🧪 Testing verify-pipeline grouping keys with non-Latin text (#2393)...');
try {
  const vpKeyTmp = mkdtempSync(join(tmpdir(), 'scope-verify-unicode-'));
  try {
    const vpKeyReports = join(vpKeyTmp, 'reports');
    mkdirSync(vpKeyReports, { recursive: true });
    const vpKeyTracker = join(vpKeyTmp, 'applications.md');
    const vpKeyEnv = {
      ...process.env, SCOPE_TRACKER: vpKeyTracker, SCOPE_REPORTS: vpKeyReports, SCOPE_DB: join(vpKeyTmp, 'scope-test'),
    };
    const jaReport = (company, role) =>
      `# Evaluación: ${company} — ${role}\n\n## Machine Summary\n\n\`\`\`yaml\ncompany: "${company}"\nrole: "${role}"\nscore: 4.0\n\`\`\`\n`;

    // Two different roles at one non-Latin company: not duplicate reports.
    writeFileSync(join(vpKeyReports, '001-yamabuki-2026-01-04.md'), jaReport('株式会社ヤマブキ', 'データアナリスト'));
    writeFileSync(join(vpKeyReports, '002-yamabuki-2026-01-05.md'), jaReport('株式会社ヤマブキ', 'バックエンドエンジニア（アプリ基盤）'));
    // Control: the same non-Latin role twice must still be caught.
    writeFileSync(join(vpKeyReports, '003-kogane-2026-01-06.md'), jaReport('株式会社コガネ', 'プロダクトエンジニア'));
    writeFileSync(join(vpKeyReports, '004-kogane-2026-01-07.md'), jaReport('株式会社コガネ', 'プロダクトエンジニア'));

    writeFileSync(vpKeyTracker,
      '# Applications Tracker\n\n' +
      '| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |\n' +
      '|---|------|---------|-----|------|-------|--------|-----|--------|-------|\n' +
      // (a) Different non-Latin companies AND different non-Latin roles.
      '| 1 | 2026-01-04 | 株式会社アカネ | — | バックエンドエンジニア（自社サービス「配膳便」） | 4.1/5 | Evaluated | ❌ | [1](reports/001-yamabuki-2026-01-04.md) | ok |\n' +
      '| 2 | 2026-01-05 | 株式会社コガネ | — | プロダクトエンジニア（サーバサイド/フロントエンド両面） | 4.1/5 | Evaluated | ❌ | [2](reports/002-yamabuki-2026-01-05.md) | ok |\n' +
      // (b) One company, two genuinely different non-Latin roles.
      '| 3 | 2026-01-06 | 株式会社ヤマブキ | — | データアナリスト | 3.2/5 | Evaluated | ❌ | [3](reports/003-kogane-2026-01-06.md) | ok |\n' +
      '| 4 | 2026-01-07 | 株式会社ヤマブキ | — | バックエンドエンジニア（アプリ基盤） | 4.4/5 | Evaluated | ❌ | [4](reports/004-kogane-2026-01-07.md) | ok |\n' +
      // (c) Control: identical non-Latin company+role is a real duplicate.
      '| 5 | 2026-01-08 | 株式会社ミドリ | — | フルスタックエンジニア | 4.3/5 | Evaluated | ❌ | — | first |\n' +
      '| 6 | 2026-01-09 | 株式会社ミドリ | — | フルスタックエンジニア | 4.3/5 | Evaluated | ❌ | — | second |\n' +
      // (d) Check 11: one role reached through two non-Latin agencies.
      '| 7 | 2026-01-10 | 株式会社アオゾラ | リクルート | 会計プロダクトエンジニア | 4.0/5 | Applied | ❌ | — | via A |\n' +
      '| 8 | 2026-01-11 | 株式会社アオゾラ | パーソル | 会計プロダクトエンジニア | 4.0/5 | Applied | ❌ | — | via B |\n' +
      // (e) Combining marks: Devanagari matras carry meaning and have no
      // precomposed form, so NFKC cannot fold them into the base letter.
      // Dropping \p{M} would key कंपनी and कपनी identically — the same
      // collision as (a), one script over, and modes/hi ships a Hindi market.
      '| 9 | 2026-01-12 | कंपनी सॉफ्टवेयर | — | बैकएंड इंजीनियर | 4.0/5 | Evaluated | ❌ | — | with matras |\n' +
      '| 10 | 2026-01-13 | कपनी सफटवयर | — | बकएड इजीनियर | 4.0/5 | Evaluated | ❌ | — | matras stripped |\n');

    const vpKeyOut = run(NODE, ['scripts/validation/verify-pipeline.mjs'], { env: vpKeyEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    if (vpKeyOut === null) {
      fail('verify-pipeline crashed on non-Latin grouping fixture (#2393)');
    } else {
      const dupLines = vpKeyOut.split('\n').filter(l => l.includes('Possible duplicates'));

      if (!dupLines.some(l => /#1\b/.test(l) && /#2\b/.test(l))) {
        pass('verify-pipeline keeps distinct non-Latin companies apart (#2393)');
      } else {
        fail(`verify-pipeline clustered unrelated non-Latin companies: ${dupLines.join(' | ')}`);
      }

      if (!dupLines.some(l => /#3\b/.test(l) && /#4\b/.test(l))) {
        pass('verify-pipeline keeps distinct non-Latin roles at one company apart (#2393)');
      } else {
        fail(`verify-pipeline clustered distinct non-Latin roles: ${dupLines.join(' | ')}`);
      }

      if (dupLines.some(l => /#5\b/.test(l) && /#6\b/.test(l))) {
        pass('verify-pipeline still flags a genuine non-Latin duplicate row pair (#2393)');
      } else {
        fail('verify-pipeline missed a genuine duplicate with identical non-Latin company+role');
      }

      const dupReportLines = vpKeyOut.split('\n').filter(l => l.includes('Duplicate reports for same company+role'));
      if (!dupReportLines.some(l => l.includes('001-yamabuki') && l.includes('002-yamabuki'))) {
        pass('verify-pipeline keeps two non-Latin roles under one company slug apart (#2393)');
      } else {
        fail(`verify-pipeline clustered distinct non-Latin report roles: ${dupReportLines.join(' | ')}`);
      }
      if (dupReportLines.some(l => l.includes('003-kogane') && l.includes('004-kogane'))) {
        pass('verify-pipeline still flags two reports for one non-Latin company+role (#2393)');
      } else {
        fail('verify-pipeline missed a genuine duplicate report pair with a non-Latin role');
      }

      if (vpKeyOut.includes('Cross-channel duplicate') && vpKeyOut.includes('リクルート') && vpKeyOut.includes('パーソル')) {
        pass('verify-pipeline flags one role reached via two non-Latin agencies (#2393)');
      } else {
        fail('verify-pipeline missed a cross-channel duplicate between two non-Latin agencies');
      }

      if (!dupLines.some(l => /#9\b/.test(l) && /#10\b/.test(l))) {
        pass('verify-pipeline keeps Devanagari names differing only by combining marks apart');
      } else {
        fail(`verify-pipeline collapsed Devanagari names that differ by matras: ${dupLines.join(' | ')}`);
      }
    }
  } finally {
    rmSync(vpKeyTmp, { recursive: true, force: true });
  }
} catch (e) {
  fail(`verify-pipeline non-Latin grouping key tests crashed (#2393): ${e.message}`);
}

// dedup-tracker / normalize-statuses rebuilt promoted rows with
// `parts.slice(1, -1)`, which assumes the closing `|` produced a trailing empty
// cell. A valid row written WITHOUT a trailing pipe keeps its real last cell
// (the notes) at the end, so the old reconstruction silently dropped the notes
// when promoting a keeper's status during dedup. rebuildRow() now preserves it.
console.log('\n🧪 Testing dedup row rebuild preserves notes on no-trailing-pipe rows...');
try {
  const rebuildTmp = mkdtempSync(join(tmpdir(), 'scope-rebuild-'));
  try {
    mkdirSync(join(rebuildTmp, 'data'));
    const tracker = join(rebuildTmp, 'data', 'applications.md');
    // Keeper row #50 has the higher score AND no trailing pipe; dup #51 carries a
    // more-advanced status (both below Applied, so the advanced-status safety
    // guard doesn't block the collapse), so dedup promotes #50's status and
    // rewrites the row — exercising rebuildRow() on a no-trailing-pipe row.
    writeFileSync(tracker,
      '# Applications Tracker\n\n' +
      '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n' +
      '|---|------|---------|------|-------|--------|-----|--------|-------|\n' +
      '| 50 | 2026-02-01 | Globex | Widget Engineer | 4.5/5 | Rejected | ❌ | [50](../reports/050-widget.md) | KEEPER_NOTE_SENTINEL\n' +
      '| 51 | 2026-02-02 | Globex | Widget Engineer | 3.0/5 | Evaluated | ❌ | [51](../reports/051-widget.md) | dup row |\n');

    const r = run(NODE, ['src/cli/tracker/dedup.mjs'], { env: { ...process.env, SCOPE_TRACKER: tracker, SCOPE_DB: join(rebuildTmp, 'scope-test') } });
    if (r === null) {
      fail('dedup-tracker.mjs crashed during notes-preservation test');
    } else {
      const out = readFileSync(tracker, 'utf-8');
      const keeperRow = out.split('\n').find(l => l.includes('| 50 |'));
      if (keeperRow && keeperRow.includes('KEEPER_NOTE_SENTINEL') && keeperRow.includes('Evaluated')) {
        pass('dedup row rebuild preserves the notes column on rows without a trailing pipe');
      } else {
        fail(`dedup row rebuild dropped notes / status on no-trailing-pipe row: "${keeperRow}"`);
      }
    }
  } finally {
    rmSync(rebuildTmp, { recursive: true, force: true });
  }
} catch (e) {
  fail(`dedup row-rebuild notes test crashed: ${e.message}`);
}

// rebuildRow() is now shared from tracker-utils.mjs (extracted from the two
// copies introduced in #1004). Unit-test the helper contract directly.
console.log('\n🧪 Testing shared tracker-utils rebuildRow()...');
try {
  const { rebuildRow } = await import(pathToFileURL(join(ROOT, 'src/tracker/utils.mjs')).href);
  const cellsOf = (line) => line.split('|').map(s => s.trim());

  // Trailing-pipe row → unchanged round-trip.
  const withPipe = '| 5 | 2026-02-01 | Acme | Eng | 4.0/5 | Applied | ❌ | [5](r.md) | note |';
  if (rebuildRow(cellsOf(withPipe)) === withPipe) {
    pass('rebuildRow round-trips a row that already has a trailing pipe');
  } else {
    fail(`rebuildRow changed a trailing-pipe row: "${rebuildRow(cellsOf(withPipe))}"`);
  }

  // No-trailing-pipe row → last cell (notes) preserved, trailing pipe added.
  const noPipe = '| 5 | 2026-02-01 | Acme | Eng | 4.0/5 | Applied | ❌ | [5](r.md) | keepme';
  const rebuilt = rebuildRow(cellsOf(noPipe));
  if (rebuilt.includes('keepme') && rebuilt.endsWith('|')) {
    pass('rebuildRow preserves the notes cell on a row without a trailing pipe');
  } else {
    fail(`rebuildRow dropped notes on no-trailing-pipe row: "${rebuilt}"`);
  }

  // Extra column (e.g. a custom Location) → every cell preserved.
  const extra = '| 5 | 2026-02-01 | Acme | Eng | Berlin | 4.0/5 | Applied | ❌ | [5](r.md) | note |';
  const rebuiltExtra = rebuildRow(cellsOf(extra));
  if (rebuiltExtra === extra && rebuiltExtra.includes('Berlin')) {
    pass('rebuildRow preserves extra columns (custom Location)');
  } else {
    fail(`rebuildRow mangled an extra-column row: "${rebuiltExtra}"`);
  }
} catch (e) {
  fail(`tracker-utils rebuildRow unit test crashed: ${e.message}`);
}

// #946/#954 header-name column mapping lived only in merge-tracker; followup-cadence,
// analyze-patterns and dedup-tracker still parsed by fixed index, so an inserted
// Location column mis-parsed (Location read as Score, etc.). The logic is now shared
// in tracker-parse.mjs and all four readers use it.
console.log('\n🧪 Testing shared tracker-parse column mapping...');
try {
  const { resolveColumns, parseTrackerRow, LEGACY_COLMAP } = await import(pathToFileURL(join(ROOT, 'src/tracker/parse.mjs')).href);

  const withLocation = [
    '| # | Date | Company | Role | Location | Score | Status | PDF | Report | Notes |',
    '|---|------|---------|------|----------|-------|--------|-----|--------|-------|',
    '| 7 | 2026-06-28 | Acme | Eng | Berlin | 4.5/5 | Applied | ✅ | [7](r.md) | keep |',
  ];
  const cmLoc = resolveColumns(withLocation);
  const rowLoc = parseTrackerRow(withLocation[2], cmLoc);
  if (rowLoc && rowLoc.score === '4.5/5' && rowLoc.status === 'Applied' && rowLoc.location === 'Berlin') {
    pass('tracker-parse maps columns by header — inserted Location column does not shift Score/Status');
  } else {
    fail(`tracker-parse mis-parsed a Location-column row: ${JSON.stringify(rowLoc)}`);
  }

  const legacy = [
    '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |',
    '|---|------|---------|------|-------|--------|-----|--------|-------|',
    '| 8 | 2026-06-28 | Beta | PM | 3.0/5 | Evaluated | ❌ | [8](r.md) | n |',
  ];
  const rowLeg = parseTrackerRow(legacy[2], resolveColumns(legacy));
  if (rowLeg && rowLeg.score === '3.0/5' && rowLeg.status === 'Evaluated' && rowLeg.location === undefined) {
    pass('tracker-parse still parses the legacy fixed layout correctly');
  } else {
    fail(`tracker-parse broke the legacy layout: ${JSON.stringify(rowLeg)}`);
  }

  // No header row → falls back to legacy map; header/separator/stray rows → null.
  if (resolveColumns(['| 9 | … |']) === LEGACY_COLMAP &&
      parseTrackerRow(legacy[0], LEGACY_COLMAP) === null &&
      parseTrackerRow(legacy[1], LEGACY_COLMAP) === null &&
      parseTrackerRow('not a table row', LEGACY_COLMAP) === null) {
    pass('tracker-parse falls back to legacy map and rejects header/separator/non-rows');
  } else {
    fail('tracker-parse fallback / non-row rejection wrong');
  }
} catch (e) {
  fail(`tracker-parse unit test crashed: ${e.message}`);
}

// #1431 "Apply to #13" is ambiguous: report numbers and tracker row numbers
// diverge, and mapping company ↔ report# ↔ tracker# ↔ PDF used to require
// opening three files. find.ts resolves a report#, tracker#, or company/role
// fragment to the full pipeline identity in one read-only lookup.
console.log('\n🧪 Testing find.ts pipeline identity lookup...');
try {
  const { parseTrackerRows, parsePdfIndex, findMatches } = await import(pathToFileURL(join(ROOT, 'src/search/find.ts')).href);

  // Tracker# and report# intentionally diverge: row 3 carries report 12, and a
  // different row is numbered 12 — the exact friction the tool exists to solve.
  const rows = parseTrackerRows([
    '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |',
    '|---|------|---------|------|-------|--------|-----|--------|-------|',
    '| 3 | 2026-06-01 | Acme Labs | Platform Engineer | 4.2/5 | **Applied** (2026-06-02) | ✅ | [12](reports/012-acme-labs-2026-06-01.md) | strong fit |',
    '| 12 | 2026-06-10 | Globex | Data Engineer | 3.8/5 | Evaluated | ❌ | [15](reports/015-globex-2026-06-10.md) | — |',
  ].join('\n'));
  const pdfIndex = parsePdfIndex(
    '# report\tpdf\thtml\tformat\tdate — written by generate-pdf.ts, do not edit\n' +
    '012\toutput/cv-acme-labs.pdf\toutput/cv-acme-labs.html\tats\t2026-06-01\n');

  const byTracker = findMatches(rows, '3', pdfIndex);
  if (byTracker.length === 1 && byTracker[0].company === 'Acme Labs' &&
      byTracker[0].trackerNum === 3 && byTracker[0].reportNum === '12' &&
      byTracker[0].reportPath === 'reports/012-acme-labs-2026-06-01.md' &&
      byTracker[0].status === 'Applied' &&
      byTracker[0].pdfPath === 'output/cv-acme-labs.pdf') {
    pass('find.ts resolves a tracker# to company, report#, canonical status, and PDF path');
  } else {
    fail(`find.ts tracker# lookup wrong: ${JSON.stringify(byTracker)}`);
  }

  // "12" is both Acme's report# and Globex's tracker# — both rows must surface
  // (with the zero-padded "012" report-link form treated as the same number).
  const ambiguous = findMatches(rows, '012', pdfIndex);
  const companies = ambiguous.map(m => m.company).sort();
  if (ambiguous.length === 2 && companies[0] === 'Acme Labs' && companies[1] === 'Globex') {
    pass('find.ts surfaces report#/tracker# collisions as multiple matches (zero-pad normalized)');
  } else {
    fail(`find.ts numeric collision lookup wrong: ${JSON.stringify(ambiguous)}`);
  }

  const byFragment = findMatches(rows, 'acme', pdfIndex);
  if (byFragment.length === 1 && byFragment[0].company === 'Acme Labs') {
    pass('find.ts matches a case-insensitive company fragment');
  } else {
    fail(`find.ts company fragment lookup wrong: ${JSON.stringify(byFragment)}`);
  }

  // Fuzzy multi-word lookup reuses role-matcher.mjs (stopwords like "remote"
  // dropped) instead of reinventing matching.
  const byFuzzy = findMatches(rows, 'remote data engineer', pdfIndex);
  if (byFuzzy.length === 1 && byFuzzy[0].company === 'Globex' && byFuzzy[0].pdfPath === null) {
    pass('find.ts fuzzy-matches a role phrase via role-matcher and reports a missing PDF');
  } else {
    fail(`find.ts fuzzy role lookup wrong: ${JSON.stringify(byFuzzy)}`);
  }

  if (findMatches(rows, 'no-such-company', pdfIndex).length === 0) {
    pass('find.ts returns zero matches cleanly for an unknown query');
  } else {
    fail('find.ts matched a query that exists nowhere in the tracker');
  }
} catch (e) {
  fail(`find.ts unit test crashed: ${e.message}`);
}

// dedup-tracker reads AND writes by column; with a Location column its status
// promotion must target the Status cell, not fixed parts[6].
console.log('\n🧪 Testing dedup-tracker with an inserted Location column...');
try {
  const locTmp = mkdtempSync(join(tmpdir(), 'scope-dedup-loc-'));
  try {
    mkdirSync(join(locTmp, 'data'));
    const tracker = join(locTmp, 'data', 'applications.md');
    // Two dup rows (same company+role) with a Location column. Keeper #60 has the
    // higher score but the lower status; dedup must promote its Status cell.
    writeFileSync(tracker,
      '# Applications Tracker\n\n' +
      '| # | Date | Company | Role | Location | Score | Status | PDF | Report | Notes |\n' +
      '|---|------|---------|------|----------|-------|--------|-----|--------|-------|\n' +
      '| 60 | 2026-02-01 | Globex | Widget Engineer | Berlin | 4.5/5 | Rejected | ❌ | [60](r.md) | LOC_SENTINEL |\n' +
      '| 61 | 2026-02-02 | Globex | Widget Engineer | Berlin | 3.0/5 | Evaluated | ❌ | [61](r.md) | dup |\n');

    const r = run(NODE, ['src/cli/tracker/dedup.mjs'], { env: { ...process.env, SCOPE_TRACKER: tracker, SCOPE_DB: join(locTmp, 'scope-test') } });
    if (r === null) {
      fail('dedup-tracker crashed on a Location-column tracker');
    } else {
      const out = readFileSync(tracker, 'utf-8');
      const keeper = out.split('\n').find(l => l.includes('| 60 |'));
      // Status cell promoted to Evaluated; Location (Berlin) and the score untouched.
      if (keeper && keeper.includes('Berlin') && keeper.includes('4.5/5') && keeper.includes('Evaluated') && keeper.includes('LOC_SENTINEL')) {
        pass('dedup-tracker promotes the Status cell (not a fixed index) on a Location-column tracker');
      } else {
        fail(`dedup-tracker mis-handled a Location-column row: "${keeper}"`);
      }
    }
  } finally {
    rmSync(locTmp, { recursive: true, force: true });
  }
} catch (e) {
  fail(`dedup-tracker Location-column test crashed: ${e.message}`);
}

