// tests/tracker-i18n-and-column-order.test.mjs — Turkish dotted-capital
// status casing (#2704), role-title tokenization across non-Latin scripts
// (#2781), merge-tracker with distinct non-Latin companies (#2429), and
// merge-tracker TSV column-order tolerance (#1427).
//
// Extracted verbatim from test-all.mjs (Taiga SCOPE Story #2 / Task #14).
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { pathToFileURL } from 'url';
import { pass, fail, run, rmSync, ROOT, NODE } from './helpers.mjs';

// ── TURKISH DOTTED-CAPITAL CASING (#2704 review) ──────────────────
// JS lowercases `İ` (U+0130) to `i` + COMBINING DOT ABOVE (U+0307) and the mark
// survives, so `TEKLİF` became `tekli\u0307f` and matched no alias. Uppercase
// status words are ordinary in Turkish, so every all-caps Turkish row missed.
// foldStatusInput drops U+0307 after lowercasing, which repairs 31 of the 32
// affected spellings at once; the 32nd (`İŞE ALINDI`, where dotless `ı`
// uppercases to `I` and lowercases back to dotted `i`) is covered by an alias.
console.log('\n🧪 Testing Turkish uppercase status resolution (#2704)...');
try {
  const { loadCanonicalStates, foldStatusInput } = await import(pathToFileURL(join(ROOT, 'src/tracker/utils.mjs')).href);
  const { normalizeStatus: cadenceNorm } = await import(pathToFileURL(join(ROOT, 'src/followup/cadence.ts')).href);
  const states = loadCanonicalStates(join(ROOT, 'templates', 'states.yml'));

  // The fold must not be able to collapse two different states: no canonical
  // id/label/alias may itself contain U+0307.
  const marked = [];
  for (const st of states) {
    for (const v of [st.id, st.label, ...st.aliases]) {
      if (String(v).normalize('NFD').includes('\u0307')) marked.push(`${st.id}:${v}`);
    }
  }
  marked.length === 0
    ? pass('no canonical state value carries U+0307, so the fold cannot merge two states (#2704)')
    : fail(`a canonical value contains U+0307 — folding it could collapse states: ${marked.join(', ')}`);

  // Every value, in every casing a user can produce, resolves to its own state.
  const misses = [];
  for (const st of states) {
    for (const v of [st.id, st.label, ...st.aliases]) {
      for (const typed of [String(v), String(v).toLocaleUpperCase('tr'), String(v).toUpperCase()]) {
        if (cadenceNorm(typed) !== st.id) misses.push(`${JSON.stringify(typed)}->${cadenceNorm(typed)} (want ${st.id})`);
      }
    }
  }
  misses.length === 0
    ? pass('every state resolves from its as-written, Turkish-uppercase and plain-uppercase spellings (#2704)')
    : fail(`${misses.length} spelling(s) do not resolve: ${misses.slice(0, 6).join(', ')}`);

  // The specific reproductions from the review.
  const cases = [['TEKLİF', 'offer'], ['DEĞERLENDİRİLDİ', 'evaluated'], ['KABUL EDİLDİ', 'hired'], ['İŞE ALINDI', 'hired']];
  const wrong = cases.filter(([raw, want]) => cadenceNorm(raw) !== want);
  wrong.length === 0
    ? pass('the all-caps Turkish cases from the #2704 review resolve correctly')
    : fail(`all-caps Turkish still failing: ${wrong.map(([r, w]) => `${r}->${cadenceNorm(r)} (want ${w})`).join(', ')}`);

  // PAIR SEMANTICS, not implementation. The assertions above prove the fold
  // repairs Turkish; they say nothing about what else it reaches. 462d2765
  // shipped this same fold as NFD -> strip -> NFC on the company key, which
  // also decomposed the PRECOMPOSED dots of z-dot, e-dot and g-dot and
  // collapsed Zubr/Zubr, Eme/Eme and Generali/Generali -- Polish, Lithuanian
  // and Maltese losing a distinction with every existing test still green
  // (undone in 5df43e7). The status fold carried the identical defect; these
  // pin the OUTCOME rather than the implementation.
  {
    const pairs = [
      ['TEKL\u0130F', 'teklif', true, 'Turkish dotted capital: the dot is a casing artifact'],
      ['KABUL ED\u0130LD\u0130', 'kabul edildi', true, 'same artifact, multi-word'],
      ['\u017Bubr', 'Zubr', false, 'Polish z-dot: the dot is a letter the user typed'],
      ['\u0116m\u0117', 'Eme', false, 'Lithuanian e-dot: same class'],
      ['\u0120enerali', 'Generali', false, 'Maltese g-dot'],
      ['\u0160koda', 'Skoda', false, 'caron typed by the user'],
      ['Nestl\u00E9', 'Nestle', false, 'accent typed by the user'],
    ];
    const wrong = pairs.filter(([a, b, mustMatch]) => (foldStatusInput(a) === foldStatusInput(b)) !== mustMatch);
    wrong.length === 0
      ? pass('foldStatusInput folds the casing artifact only - typed dots and accents still separate (#2704)')
      : fail(`foldStatusInput pair semantics wrong: ${wrong.map(([a, b, m]) => `${a}/${b} expected ${m ? 'match' : 'differ'}`).join('; ')}`);
  }

  foldStatusInput('TEKLİF') === 'teklif'
    ? pass('foldStatusInput strips the combining dot JS introduces (#2704)')
    : fail(`foldStatusInput('TEKLİF') = ${JSON.stringify(foldStatusInput('TEKLİF'))}, expected "teklif"`);
} catch (e) {
  fail(`Turkish casing guard crashed: ${e.message}`);
}

// ── ROLE TITLES IN NON-LATIN SCRIPTS (#2781) ──────────────────────
// roleTokens ran an [a-z0-9\s] strip, so every non-Latin role title tokenized
// to []. merge-tracker's dedup then never matched two spellings of the SAME
// role at the same company, and a re-evaluation was appended as a duplicate row
// instead of updating the existing one — while the Latin equivalent merged
// cleanly. normalizeTitle also stripped every \p{Mn}, folding Devanagari
// matras, Cyrillic breve and Japanese dakuten onto their bases.
console.log('\n🧪 Testing role tokenization across scripts (#2781)...');
try {
  const { roleTokens, roleFuzzyMatch } = await import(pathToFileURL(join(ROOT, 'src/matching/role-matcher.mjs')).href);

  const empty = ['\u0411\u044D\u043A\u0435\u043D\u0434-\u0440\u0430\u0437\u0440\u0430\u0431\u043E\u0442\u0447\u0438\u043A', '\u0938\u0949\u092B\u094D\u091F\u0935\u0947\u092F\u0930 \u0907\u0902\u091C\u0940\u0928\u093F\u092F\u0930'].filter((t) => roleTokens(t).length === 0);
  empty.length === 0
    ? pass('space-separated non-Latin role titles produce tokens (#2781)')
    : fail(`role titles still tokenize to nothing: ${empty.join(', ')}`);

  const samePairs = [
    ['Backend Engineer, Payments', 'Backend Engineer (Payments)'],
    ['\u0411\u044D\u043A\u0435\u043D\u0434-\u0440\u0430\u0437\u0440\u0430\u0431\u043E\u0442\u0447\u0438\u043A, \u043F\u043B\u0430\u0442\u0435\u0436\u0438', '\u0411\u044D\u043A\u0435\u043D\u0434-\u0440\u0430\u0437\u0440\u0430\u0431\u043E\u0442\u0447\u0438\u043A (\u043F\u043B\u0430\u0442\u0435\u0436\u0438)'],
  ];
  const notMatched = samePairs.filter(([a, b]) => !roleFuzzyMatch(a, b));
  notMatched.length === 0
    ? pass('the same role written with different punctuation matches in every script (#2781)')
    : fail(`same-role pairs did not match: ${notMatched.map(([a]) => a).join('; ')}`);

  const diffPairs = [
    ['Backend Engineer', 'Data Scientist'],
    ['\u0411\u044D\u043A\u0435\u043D\u0434-\u0440\u0430\u0437\u0440\u0430\u0431\u043E\u0442\u0447\u0438\u043A', '\u0410\u043D\u0430\u043B\u0438\u0442\u0438\u043A \u0434\u0430\u043D\u043D\u044B\u0445'],
  ];
  const wronglyMatched = diffPairs.filter(([a, b]) => roleFuzzyMatch(a, b));
  wronglyMatched.length === 0
    ? pass('different roles stay distinct in every script (#2781)')
    : fail(`widening merged different roles: ${wronglyMatched.map(([a, b]) => `${a}/${b}`).join('; ')}`);

  // Marks that carry meaning survive; Latin accent-folding is unchanged (#2209).
  const marks = [
    ['\u0915\u0902\u092A\u0928\u0940', '\u0915\u092A\u0928\u0940', false, 'Devanagari matra'],
    ['\u0419\u043E\u0433\u0443\u0440\u0442', '\u0418\u043E\u0433\u0443\u0440\u0442', false, 'Cyrillic breve'],
    ['S\u00EAnior Backend Engineer', 'Senior Backend Engineer', true, 'Latin accent folding (#2209)'],
  ];
  const markWrong = marks.filter(([a, b, must]) => (roleTokens(a).join(' ') === roleTokens(b).join(' ')) !== must);
  markWrong.length === 0
    ? pass('meaningful marks survive while Latin accents still fold (#2781)')
    : fail(`mark handling wrong: ${markWrong.map(([a, b, m, why]) => `${a}/${b} expected ${m ? 'same' : 'different'} (${why})`).join('; ')}`);
} catch (e) {
  fail(`role tokenization guard crashed: ${e.message}`);
}

// ── MERGE-TRACKER: DISTINCT NON-LATIN COMPANIES (#2429) ───────────
// Sibling of the #1603 via guard, one column over. normalizeCompany() stripped
// [^a-z0-9], so EVERY non-Latin company name folded to '' and compared equal to
// every other one — merge-tracker's company+role fallback then treated
// applications at two different companies as the same row and silently
// overwrote one. applications.md is gitignored with no .bak, so the losing
// evaluation was unrecoverable.
console.log('\n🧪 Testing merge-tracker with distinct non-Latin companies (#2429)...');
try {
  const { normalizeCompany } = await import(pathToFileURL(join(ROOT, 'src/tracker/utils.mjs')).href);

  // Unit: distinct scripts must produce distinct, non-empty keys.
  const keys = ['アクメ株式会社', 'グロベックス合同会社', 'Яндекс', '北京字节跳动'].map(normalizeCompany);
  if (keys.every(k => k !== '') && new Set(keys).size === keys.length) {
    pass('normalizeCompany gives every non-Latin company a distinct non-empty key (#2429)');
  } else {
    fail(`non-Latin company keys collapsed: ${JSON.stringify(keys)}`);
  }
  // Combining marks must SURVIVE the fold. Indic matras have no precomposed
  // form, so a key that strips \p{M} makes Devanagari कंपनी and कपनी (and क
  // and का) identical — re-introducing, for the shipped hi/ar locales, exactly
  // the collision this fix removes for ja/zh/ru. This is why normalizeCompany
  // delegates to normalizeTextKey (which keeps \p{M}) rather than to a
  // company-local fold (#2429 review, #2445).
  const markPairs = [['कंपनी', 'कपनी'], ['क', 'का']];
  if (markPairs.every(([a, b]) => normalizeCompany(a) !== normalizeCompany(b))) {
    pass('company keys keep combining marks, so Devanagari names differing only in matras stay distinct (#2429)');
  } else {
    fail('combining marks stripped from the company key — Indic names differing only in matras now collide');
  }
  // The `?` unknown-employer marker MUST still fold to '' — the #1596
  // cross-channel guard depends on those rows sharing one key.
  if (normalizeCompany('?') === '' && normalizeCompany('—') === '') {
    pass('punctuation-only company still folds to the empty key, preserving the #1596 guard (#2429)');
  } else {
    fail('punctuation-only company no longer folds to empty — the #1596 cross-channel guard is broken');
  }
  // NFKC: full-width and half-width spellings are the same company.
  if (normalizeCompany('ＡＣＭＥ') === normalizeCompany('ACME')) {
    pass('NFKC folds full-width and half-width company spellings together (#2429)');
  } else {
    fail('full-width company name did not fold to its half-width spelling');
  }
  // Latin path unchanged.
  if (normalizeCompany('Acme Inc.') === 'acmeinc' && normalizeCompany('ACME, INC') === 'acmeinc') {
    pass('Latin company keys are unchanged by the Unicode-aware fold (#2429)');
  } else {
    fail('Latin company key changed — existing dedup/selector behaviour would shift');
  }

  // End-to-end: two different non-Latin companies, fuzzy-matching role titles.
  const coTmp = mkdtempSync(join(tmpdir(), 'scope-nonlatin-co-'));
  try {
    mkdirSync(join(coTmp, 'data'));
    mkdirSync(join(coTmp, 'reports'));
    const additionsDir = join(coTmp, 'additions');
    mkdirSync(additionsDir);
    const tracker = join(coTmp, 'data', 'applications.md');
    writeFileSync(tracker,
      '# Applications Tracker\n\n' +
      '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n' +
      '|---|------|---------|------|-------|--------|-----|--------|-------|\n' +
      '| 1 | 2026-01-04 | アクメ株式会社 | Backend Engineer, Payments Platform | 4.0/5 | Evaluated | ❌ | [1](../reports/001-acme-2026-01-04.md) | first company |\n');
    for (const n of ['001-acme-2026-01-04', '002-globex-2026-01-05']) {
      writeFileSync(join(coTmp, 'reports', `${n}.md`), '# fixture\n');
    }
    // DIFFERENT company, same role title → a real second application that must
    // be ADDED, not silently merged over the first.
    writeFileSync(join(additionsDir, '002-globex.tsv'),
      '2\t2026-01-05\tグロベックス合同会社\tBackend Engineer, Payments Platform\tEvaluated\t4.1/5\t❌\t[2](reports/002-globex-2026-01-05.md)\tsecond company\n');

    const coResult = run(NODE, ['src/tracker/merge.mjs'], { env: { ...process.env, SCOPE_TRACKER: tracker, SCOPE_ADDITIONS: additionsDir, SCOPE_DB: join(coTmp, 'scope-test') } });
    if (coResult === null) {
      fail('merge-tracker.mjs crashed during non-Latin company test (#2429)');
    } else {
      const merged = readFileSync(tracker, 'utf-8');
      if (merged.includes('アクメ株式会社') && merged.includes('グロベックス合同会社')) {
        pass('two different non-Latin companies stay two rows (#2429)');
      } else {
        fail('a non-Latin company was silently overwritten by a different one — the evaluation is unrecoverable (#2429)');
      }
      const rows = merged.split('\n').filter(l => l.startsWith('| ') && /\| \d+ \|/.test(l));
      if (rows.length === 2) {
        pass('merge-tracker added the second non-Latin company instead of merging (#2429)');
      } else {
        fail(`expected 2 tracker rows after merge, got ${rows.length}`);
      }
    }
  } finally {
    rmSync(coTmp, { recursive: true, force: true });
  }
} catch (e) {
  fail(`non-Latin company tests crashed: ${e.message}`);
}

// ── MERGE-TRACKER TSV COLUMN-ORDER TOLERANCE (#1427) ─────────────
// Batch TSVs write (status, score); applications.md is (score, status). A
// generator that swaps the two must not merge silently — the score column is
// identified by content pattern, and an undecidable pair is skipped loudly.
console.log('\n🧪 Testing merge-tracker TSV column-order tolerance (#1427)...');
try {
  const { resolveScoreStatus, looksLikeScoreCell } = await import(pathToFileURL(join(ROOT, 'src/tracker/parse.mjs')).href);

  // Unit: content-pattern discriminator
  if (looksLikeScoreCell('4.2/5') && looksLikeScoreCell('5/5') && looksLikeScoreCell('N/A') && looksLikeScoreCell('DUP') && looksLikeScoreCell('**3.5/5**')) {
    pass('looksLikeScoreCell accepts score cells (incl. N/A, DUP, bolded)');
  } else {
    fail('looksLikeScoreCell rejected a valid score cell');
  }
  if (!looksLikeScoreCell('Evaluated') && !looksLikeScoreCell('Applied') && !looksLikeScoreCell('')) {
    pass('looksLikeScoreCell rejects status labels and blanks');
  } else {
    fail('looksLikeScoreCell matched a non-score cell');
  }

  const std = resolveScoreStatus('Evaluated', '4.2/5');
  const swp = resolveScoreStatus('4.2/5', 'Evaluated');
  if (std && std.score === '4.2/5' && std.status === 'Evaluated' &&
      swp && swp.score === '4.2/5' && swp.status === 'Evaluated') {
    pass('resolveScoreStatus maps both column orders to the same result');
  } else {
    fail(`resolveScoreStatus order handling: std=${JSON.stringify(std)} swp=${JSON.stringify(swp)}`);
  }
  if (resolveScoreStatus('Evaluated', 'Applied') === null && resolveScoreStatus('4.2/5', '5/5') === null) {
    pass('resolveScoreStatus returns null when neither or both cells look like a score');
  } else {
    fail('resolveScoreStatus should be undecidable for two statuses or two scores');
  }

  // #1799: em dash / hyphen recognized as score-cell sentinels, matching the
  // tracker's own "no data" convention used in every other column, alongside
  // the pre-existing N/A / DUP sentinels — for backfilled no-score entries
  // (e.g. a rejection email for a role never run through an evaluation).
  if (looksLikeScoreCell('—') && looksLikeScoreCell('-')) {
    pass('looksLikeScoreCell accepts em-dash and hyphen sentinels (#1799)');
  } else {
    fail('looksLikeScoreCell rejected the em-dash/hyphen sentinels');
  }
  const backfilled = resolveScoreStatus('—', 'Rejected');
  const backfilledSwapped = resolveScoreStatus('Rejected', '—');
  if (backfilled && backfilled.score === '—' && backfilled.status === 'Rejected' &&
      backfilledSwapped && backfilledSwapped.score === '—' && backfilledSwapped.status === 'Rejected') {
    pass('resolveScoreStatus resolves a backfilled em-dash score against a status in either order (#1799)');
  } else {
    fail(`resolveScoreStatus backfilled em-dash handling: std=${JSON.stringify(backfilled)} swp=${JSON.stringify(backfilledSwapped)}`);
  }
  // The #1427 guard must still refuse truly ambiguous rows: two sentinel-like
  // cells give no way to tell score from status.
  if (resolveScoreStatus('—', '-') === null && resolveScoreStatus('—', 'N/A') === null) {
    pass('resolveScoreStatus still refuses two sentinel-like cells as ambiguous (#1427 guard intact)');
  } else {
    fail('resolveScoreStatus should stay undecidable for two sentinel-like cells');
  }

  // End-to-end: a swapped-column TSV merges correctly; an undecidable one is skipped.
  const colTmp = mkdtempSync(join(tmpdir(), 'scope-colorder-'));
  try {
    mkdirSync(join(colTmp, 'data'));
    mkdirSync(join(colTmp, 'reports'));
    const additionsDir = join(colTmp, 'additions');
    mkdirSync(additionsDir);
    const tracker = join(colTmp, 'data', 'applications.md');
    writeFileSync(tracker,
      '# Applications Tracker\n\n' +
      '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n' +
      '|---|------|---------|------|-------|--------|-----|--------|-------|\n' +
      '| 1 | 2026-01-04 | AnchorCo | Platform Engineer | 4.0/5 | Evaluated | ❌ | [1](../reports/001-anchorco-2026-01-04.md) | existing |\n');
    for (const n of ['001-anchorco-2026-01-04', '002-swapco-2026-01-05', '003-ambigco-2026-01-05', '004-boldco-2026-01-05']) {
      writeFileSync(join(colTmp, 'reports', `${n}.md`), '# fixture\n');
    }
    // Swapped order: score BEFORE status (4.6/5 then Evaluated).
    writeFileSync(join(additionsDir, '002-swapco.tsv'),
      '2\t2026-01-05\tSwapCo\tData Engineer\t4.6/5\tEvaluated\t❌\t[2](reports/002-swapco-2026-01-05.md)\tswapped cols\n');
    // Undecidable: two status-like cells, no score → must be skipped, not merged.
    writeFileSync(join(additionsDir, '003-ambigco.tsv'),
      '3\t2026-01-05\tAmbigCo\tAnalyst\tEvaluated\tApplied\t❌\t[3](reports/003-ambigco-2026-01-05.md)\tno score\n');
    // Bold score cell → detected AND persisted write-canonical (unbolded).
    writeFileSync(join(additionsDir, '004-boldco.tsv'),
      '4\t2026-01-05\tBoldCo\tSRE\tEvaluated\t**4.7/5**\t❌\t[4](reports/004-boldco-2026-01-05.md)\tbold score\n');

    const mergeResult = run(NODE, ['src/tracker/merge.mjs'], { env: { ...process.env, SCOPE_TRACKER: tracker, SCOPE_ADDITIONS: additionsDir, SCOPE_DB: join(colTmp, 'scope-test') } });
    if (mergeResult === null) {
      fail('merge-tracker.mjs crashed during column-order test');
    } else {
      const merged = readFileSync(tracker, 'utf-8');
      const swapRow = merged.split('\n').find(l => l.includes('SwapCo')) || '';
      // buildRow writes `| … | score | status | … |`, so the score must land in the
      // score column and status in the status column despite the swapped input.
      if (swapRow.includes('| 4.6/5 | Evaluated |')) {
        pass('swapped-column TSV merges with score and status in the correct columns');
      } else {
        fail(`swapped TSV mis-merged: "${swapRow.trim()}"`);
      }
      if (!merged.includes('AmbigCo')) {
        pass('undecidable score/status row is skipped, not merged (no silent swap)');
      } else {
        fail('undecidable row was merged instead of skipped');
      }
      const boldRow = merged.split('\n').find(l => l.includes('BoldCo')) || '';
      if (boldRow.includes('| 4.7/5 | Evaluated |') && !boldRow.includes('**')) {
        pass('bold score cell is persisted write-canonical (unbolded) in the merged row');
      } else {
        fail(`bold score not canonicalized on write: "${boldRow.trim()}"`);
      }
    }
  } finally {
    rmSync(colTmp, { recursive: true, force: true });
  }
} catch (e) {
  fail(`merge-tracker column-order tests crashed: ${e.message}`);
}

