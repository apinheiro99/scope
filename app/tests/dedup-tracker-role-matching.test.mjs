// tests/dedup-tracker-role-matching.test.mjs — role-matcher fuzzy-match safety
// (#947), dedup-tracker.mjs flag validation (#2744/#2746), and dedup-tracker's
// non-Latin channel/company keying (#2393, #2429).
//
// Extracted verbatim from test-all.mjs (Taiga SCOPE Story #2 / Task #14).
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { pathToFileURL } from 'url';
import { pass, fail, run, rmSync, lastRunFailure, formatRunFailure, ROOT, NODE } from './helpers.mjs';

// ── SHARED ROLE MATCHER + DEDUP-TRACKER SAFETY (#947) ───────────
// dedup-tracker.mjs used to ship an older fuzzy role matcher than
// merge-tracker.mjs. That weaker matcher collapsed sibling roles at the same
// company when they shared generic title words such as "Full Stack Engineer",
// and could delete an already-Applied row because data/applications.md is
// normally gitignored. The matcher is now shared, and dedup protects advanced
// application states from fuzzy-only deletion.
console.log('\n🧪 Testing shared role matcher and dedup-tracker safety...');
try {
  const { roleFuzzyMatch, roleTokens } = await import(pathToFileURL(join(ROOT, 'src/matching/role-matcher.mjs')).href);

  if (!roleFuzzyMatch('Full Stack Engineer, Foundation', 'Full Stack Engineer, Guarded Releases')) {
    pass('role matcher keeps Full Stack Engineer sibling teams distinct (#947)');
  } else {
    fail('role matcher still collapses distinct Full Stack Engineer sibling teams');
  }

  if (!roleFuzzyMatch('Staff Software Engineer, API', 'Staff Software Engineer, SDK')) {
    pass('role matcher keeps short-acronym sibling teams distinct');
  } else {
    fail('role matcher collapsed API and SDK sibling teams');
  }

  if (roleFuzzyMatch('Staff Software Engineer, API', 'Staff Software Engineer, API Platform')) {
    pass('role matcher still uses short specialty acronyms for true overlaps');
  } else {
    fail('role matcher ignored a real short-acronym overlap');
  }

  // 'product' is a baseline token: "ai" is dropped by the tokenizer (2-letter,
  // not in SHORT_SPECIALTY), so without this these titles collapse to
  // [product, manager] and merge-tracker skips one as a false duplicate.
  if (!roleFuzzyMatch('Product Manager - Marketplace', 'Product Manager - AI')) {
    pass('role matcher keeps Product Manager sibling specialties distinct');
  } else {
    fail('role matcher collapsed Product Manager - Marketplace into Product Manager - AI');
  }

  if (roleFuzzyMatch('Product Manager - Marketplace', 'Product Manager - Marketplace')) {
    pass('role matcher still matches identical Product Manager titles');
  } else {
    fail('role matcher rejected an identical Product Manager title');
  }

  // A generic base title (no suffix of its own) shares every one of its tokens
  // with a specialized sibling, so the shared tokens alone used to cross the
  // Jaccard threshold — even though the sibling's extra word is exactly the
  // signal that these are two different, separately-postable openings.
  if (!roleFuzzyMatch('Senior Analytics Engineer', 'Senior Analytics Engineer, People Analytics')) {
    pass('role matcher keeps a base title distinct from its specialized-suffix sibling (#1881)');
  } else {
    fail('role matcher collapsed a base title into its specialized-suffix sibling');
  }

  // A true repost of the same base title must still match.
  if (roleFuzzyMatch('Senior Analytics Engineer', 'Senior Analytics Engineer')) {
    pass('role matcher still matches an exact-title repost');
  } else {
    fail('role matcher rejected an exact-title repost');
  }

  // Seniority omitted on one side is not a specialization suffix — still a repost.
  if (roleFuzzyMatch('Data Engineer', 'Senior Data Engineer')) {
    pass('role matcher still matches when seniority is only stated on one side');
  } else {
    fail('role matcher rejected a repost that only adds a seniority word');
  }

  // A sub-baseline qualifier on ONE side is a level disagreement, not a loose
  // rewrite: the tokenizer drops seniority words as stopwords, so these pairs
  // otherwise tokenize identically and scored a perfect Jaccard ratio, silently
  // collapsing two genuinely different requisitions (#2009).
  for (const [lower, bare] of [
    ['Associate Product Manager, TeamName', 'Product Manager, TeamName'],
    ['Junior Product Manager, TeamName', 'Product Manager, TeamName'],
    ['Entry Level Data Engineer', 'Data Engineer'],
  ]) {
    if (!roleFuzzyMatch(lower, bare)) {
      pass(`role matcher keeps "${lower}" distinct from the bare title (#2009)`);
    } else {
      fail(`role matcher collapsed "${lower}" into the bare title "${bare}"`);
    }
  }

  // Direction must not matter — the lone qualifier can be on either side.
  if (!roleFuzzyMatch('Product Manager, TeamName', 'Associate Product Manager, TeamName')) {
    pass('role matcher applies the sub-baseline gate in both argument orders (#2009)');
  } else {
    fail('role matcher only applied the sub-baseline gate in one argument order');
  }

  // Both sides sub-baseline at the same level is still the same opening.
  if (roleFuzzyMatch('Associate Product Manager, TeamName', 'Associate Product Manager, TeamName')) {
    pass('role matcher still matches two same-level Associate reposts (#2009)');
  } else {
    fail('role matcher rejected a genuine Associate-level repost');
  }

  // A repost annotation is tracking metadata, not a specialization — must still match.
  if (roleFuzzyMatch('Learning Development Designer III', 'Learning Development Designer III (Repost)')) {
    pass('role matcher does not treat a "(Repost)" annotation as a specialization marker');
  } else {
    fail('role matcher wrongly treated a "(Repost)" annotation as a distinct sibling role');
  }

  // "Member of Technical Staff" is a boilerplate level-prefix used by several
  // companies for senior IC titles. Without stripping it, "member" and
  // "technical" leaked through as apparently-discriminating tokens and made two
  // genuinely different roles register as a fuzzy-match false positive.
  if (!roleFuzzyMatch('Member of Technical Staff, Connector Platform', 'Member of Technical Staff, Backend Platform')) {
    pass('role matcher keeps distinct "Member of Technical Staff" sibling roles apart');
  } else {
    fail('role matcher collapsed distinct "Member of Technical Staff" sibling roles');
  }

  if (roleFuzzyMatch('Member of Technical Staff, Connector Platform', 'Member of Technical Staff, Connector Platform')) {
    pass('role matcher still matches an exact "Member of Technical Staff" repost');
  } else {
    fail('role matcher rejected an exact "Member of Technical Staff" repost');
  }

  // The MTS fix strips the literal "member of technical staff" phrase, not a
  // blanket stopword on "member"/"technical" — those words must keep their
  // normal discriminating role in titles where the phrase isn't present.
  if (!roleFuzzyMatch('Technical Writer, API Docs', 'Technical Writer, Onboarding Guides')) {
    pass('role matcher still treats "technical" as discriminating outside the MTS phrase');
  } else {
    fail('role matcher over-stripped "technical" outside the MTS phrase');
  }

  // A blanket "technical" stopword would also break real reposts: stripped from
  // both sides here, only "recruiter" is left, which alone can't clear the
  // 2-token overlap minimum. Phrase-aware stripping keeps "technical" as a
  // normal contributing token outside the MTS phrase, so the repost still matches.
  if (roleFuzzyMatch('Senior Technical Recruiter, EMEA', 'Technical Recruiter, EMEA')) {
    pass('role matcher still matches a real repost that happens to contain "technical"');
  } else {
    fail('role matcher rejected a real repost because "technical" was over-stripped');
  }

  // Stripping the MTS phrase can leave 0-1 tokens for a bare or short-suffix
  // title, which would otherwise fall short of the 2-token overlap minimum —
  // even for an exact repost of itself. The exact-match fast path in
  // roleFuzzyMatch guards this regardless of tokenization.
  if (roleFuzzyMatch('Member of Technical Staff', 'Member of Technical Staff')) {
    pass('role matcher matches a bare "Member of Technical Staff" exact repost');
  } else {
    fail('role matcher rejected a bare "Member of Technical Staff" exact repost');
  }

  if (roleFuzzyMatch('Member of Technical Staff, Backend', 'Member of Technical Staff, Backend')) {
    pass('role matcher matches an exact repost of a short-suffix MTS title');
  } else {
    fail('role matcher rejected an exact repost of a short-suffix MTS title');
  }

  // A non-identical repost (different punctuation) with a genuinely
  // discriminating one-word suffix still needs 2+ tokens to clear the
  // overlap minimum — the "engineer" filler (a BASELINE_TOKENS entry) pads
  // that count without ever being the sole reason two titles match.
  if (roleFuzzyMatch('Member of Technical Staff, Connector', 'Member of Technical Staff - Connector')) {
    pass('role matcher matches a punctuation-variant repost of a short-suffix MTS title');
  } else {
    fail('role matcher rejected a punctuation-variant repost of a short-suffix MTS title');
  }

  if (roleFuzzyMatch('Member of Technical Staff, Connector', 'Member of Technical Staff, Backend')) {
    fail('role matcher collapsed distinct one-word-suffix MTS roles via the "engineer" filler');
  } else {
    pass('role matcher keeps distinct one-word-suffix MTS roles apart despite the "engineer" filler');
  }

  // Slashed short acronyms used to vanish in tokenization ("(CI/CD)" → "ci cd"
  // → both dropped by the length filter), so a sibling req whose ONLY
  // distinguishing qualifier is a slashed acronym tokenized identically to the
  // bare title — the #1881 subset guard never saw an extra token — and
  // merge-tracker overwrote the Applied row's title/score/report (#2165).
  if (!roleFuzzyMatch(
    'Senior Software Engineer, Infrastructure',
    'Senior Software Engineer, Infrastructure (CI/CD)'
  )) {
    pass('role matcher keeps a slash-acronym-qualified sibling req distinct (#2165)');
  } else {
    fail('role matcher still collapses sibling reqs whose only qualifier is a slashed acronym');
  }

  if (roleFuzzyMatch(
    'Senior Software Engineer, Infrastructure (CI/CD)',
    'Senior Software Engineer, Infrastructure CI/CD'
  )) {
    pass('role matcher still matches the same slash-acronym role across punctuation variants');
  } else {
    fail('role matcher stopped matching identical slash-acronym roles');
  }

  // Accented Latin titles used to split at the accent instead of folding it, so
  // "Sênior" tokenized to ["s", "nior"]: "s" fell to the length filter and
  // "nior" survived as a phantom token that is in no stopword list. Every
  // downstream rule then misfired at once (#2207).
  // Assert the whole token list, not just the absence of "nior": a fix that
  // merely deleted non-ASCII would still leave a phantom ("snior") and pass a
  // negative check.
  const accentTokens = roleTokens('Software Engineer Node.js Sênior');
  const plainTokens = roleTokens('Software Engineer Node.js Senior');
  if (JSON.stringify(accentTokens) === JSON.stringify(plainTokens)) {
    pass('role tokenizer folds accents onto the plain-ASCII token list (#2207)');
  } else {
    fail(`accented title tokenized differently from its plain spelling: ${JSON.stringify(accentTokens)} vs ${JSON.stringify(plainTokens)}`);
  }

  // Folding must delete combining marks only. Standalone characters such as
  // "·" are separators in a title; deleting them would glue two words into a
  // single token and turn a real repost into a duplicate row.
  const separatorTokens = roleTokens('Backend Engineer·Payments');
  if (separatorTokens.includes('payments') && !separatorTokens.some(w => w.includes('engineerpayments'))) {
    pass('accent folding leaves standalone separator characters splitting words (#2207)');
  } else {
    fail(`accent folding swallowed a separator character: ${JSON.stringify(separatorTokens)}`);
  }

  // The phantom token is shared by every accented title, so it acted as a
  // discriminating overlap and pushed two unrelated roles past the Jaccard
  // threshold — exactly what the baseline-token guard exists to prevent.
  if (!roleFuzzyMatch('Software Engineer Node.js Sênior', 'Software Engineer Flutter Sênior')) {
    pass('role matcher keeps accented sibling roles distinct (#2207)');
  } else {
    fail('role matcher collapsed two accented sibling roles via the phantom accent token');
  }

  // Worse than a generic collision: "Sênior" and "Júnior" both reduce to the
  // same "nior" phantom, so opposite seniority levels matched each other while
  // the seniority-disagreement gate saw no seniority token at all.
  if (!roleFuzzyMatch('Engenheiro de Dados Sênior', 'Engenheiro de Dados Júnior')) {
    pass('role matcher keeps accented Sênior and Júnior requisitions distinct (#2207)');
  } else {
    fail('role matcher merged an accented Sênior req into an accented Júnior req');
  }

  // The same defect also caused false negatives: a genuine repost written once
  // with the accent and once without tokenized differently and never matched.
  if (roleFuzzyMatch('Engenheiro de Software Sênior, Pagamentos', 'Engenheiro de Software Senior, Pagamentos')) {
    pass('role matcher matches a repost across accented and unaccented spellings (#2207)');
  } else {
    fail('role matcher missed a repost that differs only by an accent');
  }

  // Folding must not over-merge: accented specialty words have to survive as
  // their own distinct tokens, not collapse into one another.
  if (!roleFuzzyMatch('Ingeniero de Software Sênior, Búsqueda', 'Ingeniero de Software Sênior, Pagos')) {
    pass('role matcher keeps accented specialty suffixes distinct after folding (#2207)');
  } else {
    fail('accent folding collapsed two distinct accented specialty suffixes');
  }

  // Folding is what lets the seniority gate see an accented qualifier at all.
  // Before it, "Sênior"/"Júnior" both reduced to the same "nior" phantom, which
  // survived as a non-baseline token on the qualified side only — so the
  // specialization-marker rule (strict subset + extra non-baseline word) fired
  // and returned false for BOTH. The gate itself never ran: extractSeniorities
  // saw no seniority token either way. That produced a right answer for the
  // wrong reason on "Júnior" and a plain false negative on "Sênior".
  //
  // After folding, the two cases separate on their actual meaning (#2009's
  // SUB_BASELINE_SENIORITY rule): "senior" is routinely added or dropped
  // between reposts of one req, while "junior" marks a genuinely lower-level
  // req with its own scope and req ID.
  if (roleFuzzyMatch('Sênior Product Manager, Marketplace', 'Product Manager, Marketplace')) {
    pass('accent folding lets a lone accented "Sênior" be read as the same req (#2207)');
  } else {
    fail('accented "Sênior" still blocked a repost of the same requisition');
  }

  if (!roleFuzzyMatch('Júnior Product Manager, Marketplace', 'Product Manager, Marketplace')) {
    pass('accent folding routes a lone accented "Júnior" through the sub-baseline gate (#2207)');
  } else {
    fail('accented "Júnior" collapsed a sub-baseline req into the bare title');
  }

  const dedupTmp = mkdtempSync(join(tmpdir(), 'scope-dedup-'));
  try {
    mkdirSync(join(dedupTmp, 'data'));
    const tracker = join(dedupTmp, 'data', 'applications.md');
    writeFileSync(tracker,
      '# Applications Tracker\n\n' +
      '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n' +
      '|---|------|---------|------|-------|--------|-----|--------|-------|\n' +
      '| 21 | 2026-01-08 | Acme | Full Stack Engineer, Foundation | 3.9/5 | Applied | ❌ | [21](../reports/021-foundation.md) | applied sibling |\n' +
      '| 22 | 2026-01-08 | Acme | Full Stack Engineer, Guarded Releases | 4.3/5 | Evaluated | ❌ | [22](../reports/022-guarded.md) | evaluated sibling |\n' +
      '| 23 | 2026-01-08 | Acme | Staff Software Engineer, API | 4.0/5 | Evaluated | ❌ | [23](../reports/023-api.md) | acronym sibling |\n' +
      '| 24 | 2026-01-08 | Acme | Staff Software Engineer, SDK | 4.2/5 | Evaluated | ❌ | [24](../reports/024-sdk.md) | acronym sibling |\n' +
      '| 25 | 2026-01-08 | Acme | Product Engineer, Growth | 3.8/5 | Evaluated | ❌ | [25](../reports/025-growth-old.md) | duplicate old |\n' +
      '| 26 | 2026-01-09 | Acme | Product Engineer, Growth | 4.0/5 | Evaluated | ❌ | [26](../reports/026-growth-new.md) | duplicate new |\n' +
      '| 27 | 2026-01-08 | Acme | Solutions Engineer, Revenue | 3.0/5 | Applied | ❌ | [27](../reports/027-revenue-applied.md) | applied exact-title row |\n' +
      '| 28 | 2026-01-09 | Acme | Solutions Engineer, Revenue | 4.6/5 | Evaluated | ❌ | [28](../reports/028-revenue-eval.md) | evaluated exact-title row |\n' +
      // Distinct sibling roles at one company that the old fuzzy matcher
      // false-merged (shared [software, engineer, infrastructure] → Jaccard 0.6).
      // Exact company+title matching must keep both openings.
      '| 31 | 2026-01-10 | Cohere | Software Engineer, Data Infrastructure | 3.4/5 | Evaluated | ❌ | [31](../reports/013-cohere-data-infra.md) | distinct role — must survive |\n' +
      '| 32 | 2026-01-10 | Cohere | Senior Software Engineer, Agent Infrastructure | 4.0/5 | Evaluated | ❌ | [32](../reports/014-cohere-agent-infra.md) | distinct role — higher score |\n' +
      // Exact company+role duplicate of #32 (same title, both Evaluated) — must
      // collapse to one, keeping the higher score.
      '| 33 | 2026-01-11 | Cohere | Senior Software Engineer, Agent Infrastructure | 3.7/5 | Evaluated | ❌ | [33](../reports/033-cohere-agent-dup.md) | exact-title duplicate |\n' +
      // A Hired row vs a later exact-title repost. Hired must rank as an
      // advanced status: the accepted-job record can never lose a dedup
      // contest to a higher-scored repost.
      '| 34 | 2026-01-05 | HiredCo | Platform Engineer | 3.8/5 | Hired | ❌ | [34](../reports/034-hiredco.md) | the accepted job |\n' +
      '| 35 | 2026-01-12 | HiredCo | Platform Engineer | 4.2/5 | Evaluated | ❌ | [35](../reports/035-hiredco-repost.md) | repost of the accepted job |\n' +
      // Two DIFFERENT roles sharing a stale duplicate tracker number (the
      // known merge-bug artifact, verify-pipeline Check 12). A bare number
      // match must not read as same-report identity.
      '| 36 | 2026-01-06 | NumCo | Data Engineer | 3.9/5 | Applied | ❌ | [36](../reports/036-numco-data.md) | duplicate-number, applied |\n' +
      '| 36 | 2026-01-12 | NumCo | ML Engineer | 4.5/5 | Evaluated | ❌ | [37](../reports/037-numco-ml.md) | duplicate-number, different role |\n');

    const dedupResult = run(NODE, ['src/cli/tracker/dedup.mjs'], { env: { ...process.env, SCOPE_TRACKER: tracker, SCOPE_DB: join(dirname(tracker), 'scope-test') } });
    if (dedupResult === null) {
      fail('dedup-tracker.mjs crashed during shared role matcher safety test');
    } else {
      const deduped = readFileSync(tracker, 'utf-8');

      if (deduped.includes('Full Stack Engineer, Foundation') && deduped.includes('Full Stack Engineer, Guarded Releases')) {
        pass('dedup-tracker preserves distinct Full Stack Engineer sibling rows');
      } else {
        fail('dedup-tracker removed a distinct Full Stack Engineer sibling row');
      }

      if (deduped.includes('Staff Software Engineer, API') && deduped.includes('Staff Software Engineer, SDK')) {
        pass('dedup-tracker preserves short-acronym sibling rows');
      } else {
        fail('dedup-tracker removed a short-acronym sibling row');
      }

      const growthRows = deduped.split('\n').filter(l => l.includes('Product Engineer, Growth'));
      if (growthRows.length === 1 && growthRows[0].includes('4.0/5')) {
        pass('dedup-tracker still removes a real duplicate evaluated row');
      } else {
        fail(`dedup-tracker duplicate handling broken: ${growthRows.length} Growth rows`);
      }

      const revenueRows = deduped.split('\n').filter(l => l.includes('Solutions Engineer, Revenue'));
      if (revenueRows.length === 2 && revenueRows.some(l => l.includes('Applied'))) {
        pass('dedup-tracker never removes Applied+ rows by fuzzy title match');
      } else {
        fail('dedup-tracker removed an Applied+ row by fuzzy title match');
      }

      // Duplicate tracker numbers cannot exist any more: the database keys rows by tracker number and an import reassigns a
      // colliding one (Task #839), so the old row-local-index scenario no longer applies.

      // Regression: the old fuzzy matcher scored "Software Engineer, Data
      // Infrastructure" and "Senior Software Engineer, Agent Infrastructure" at
      // Jaccard 0.6 and deleted the lower-scored distinct role. Exact
      // company+title matching must keep both openings.
      const cohereDataInfra = deduped.split('\n').filter(l => l.includes('| Software Engineer, Data Infrastructure |'));
      if (cohereDataInfra.length === 1) {
        pass('dedup-tracker keeps distinct same-company Cohere role (Data Infrastructure) — no fuzzy false-merge');
      } else {
        fail(`dedup-tracker false-merged the distinct Cohere Data Infrastructure role: ${cohereDataInfra.length} rows`);
      }

      const cohereAgentInfra = deduped.split('\n').filter(l => l.includes('| Senior Software Engineer, Agent Infrastructure |'));
      if (cohereAgentInfra.length === 1 && cohereAgentInfra[0].includes('4.0/5')) {
        pass('dedup-tracker merges an exact company+role duplicate to one (keeps highest score)');
      } else {
        fail(`dedup-tracker exact-duplicate handling broken: ${cohereAgentInfra.length} Cohere Agent Infrastructure rows`);
      }

      // Regression: Hired was missing from STATUS_RANK, so it ranked 0 — the
      // advanced-status guard never fired and a higher-scored repost deleted
      // the accepted-job record.
      const hiredRows = deduped.split('\n').filter(l => l.includes('HiredCo'));
      if (hiredRows.length === 2 && hiredRows.some(l => l.includes('Hired'))) {
        pass('dedup-tracker protects a Hired row from an exact-title repost');
      } else {
        fail(`dedup-tracker deleted the Hired row: ${hiredRows.length} HiredCo rows survive`);
      }

      // Regression: a bare tracker-number match short-circuited roleMatch, so
      // two different roles sharing a stale duplicate # merged and the Applied
      // row of a different opening was deleted.
      const numcoRows = deduped.split('\n').filter(l => l.includes('NumCo'));
      if (numcoRows.length === 2 && numcoRows.some(l => l.includes('Applied'))) {
        pass('dedup-tracker keeps different roles that share a stale duplicate tracker number');
      } else {
        fail(`dedup-tracker merged different roles across a duplicate tracker number: ${numcoRows.length} NumCo rows survive`);
      }
    }
  } finally {
    rmSync(dedupTmp, { recursive: true, force: true });
  }
} catch (e) {
  fail(`shared role matcher / dedup safety tests crashed: ${e.message}`);
}

// ── DEDUP FLAG VALIDATION (#2744) ─────────────────────────────────────────
// Any argv token dedup-tracker.mjs didn't recognize used to fall straight
// through: DRY_RUN stayed false and the script ran its real, destructive
// merge-and-write pass. `--check` (a plausible-sounding typo for --dry-run)
// happened for real. Same shape as scan-ats-full.ts (#1633/#1635).
console.log('\n🧪 Testing dedup-tracker flag validation (#2744)...');
try {
  const flagTmp = mkdtempSync(join(tmpdir(), 'scope-dedup-flags-'));
  try {
    mkdirSync(join(flagTmp, 'data'));
    const tracker = join(flagTmp, 'data', 'applications.md');
    const seedTracker =
      '# Applications Tracker\n\n' +
      '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n' +
      '|---|------|---------|------|-------|--------|-----|--------|-------|\n' +
      '| 1 | 2026-01-08 | FlagCo | Engineer | 3.9/5 | Evaluated | ❌ | [1](../reports/001-flagco.md) | first row |\n' +
      '| 1 | 2026-01-09 | FlagCo | Engineer | 4.2/5 | Evaluated | ❌ | [2](../reports/002-flagco.md) | exact duplicate |\n';
    const env = { ...process.env, SCOPE_TRACKER: tracker, SCOPE_DB: join(dirname(tracker), 'scope-test') };

    // --help / -h: print usage, exit 0, do not touch the tracker.
    writeFileSync(tracker, seedTracker);
    const helpResult = run(NODE, ['src/cli/tracker/dedup.mjs', '--help'], { env });
    if (helpResult !== null && /Usage:.*src\/cli\/tracker\/dedup\.mjs/.test(helpResult)) {
      pass('dedup-tracker --help prints usage and exits 0');
    } else {
      fail(`dedup-tracker --help should print usage and exit 0, got: ${JSON.stringify(helpResult)}`);
    }
    if (readFileSync(tracker, 'utf-8') === seedTracker) {
      pass('dedup-tracker --help does not run the dedup/write pass');
    } else {
      fail('dedup-tracker --help mutated the tracker — it must exit before any write path');
    }

    const hResult = run(NODE, ['src/cli/tracker/dedup.mjs', '-h'], { env });
    if (hResult !== null && /Usage:.*src\/cli\/tracker\/dedup\.mjs/.test(hResult)) {
      pass('dedup-tracker -h prints usage and exits 0');
    } else {
      fail(`dedup-tracker -h should print usage and exit 0, got: ${JSON.stringify(hResult)}`);
    }

    // Unrecognized flag (the #2744 repro: --check, a plausible typo for
    // --dry-run): must error, exit 1, and — critically — never reach the
    // write path.
    writeFileSync(tracker, seedTracker);
    const checkResult = run(NODE, ['src/cli/tracker/dedup.mjs', '--check'], { env });
    const checkFailure = lastRunFailure();
    if (checkResult === null && checkFailure?.status === 1 && /unrecognized flag/i.test(checkFailure.stderr)) {
      pass('dedup-tracker --check (unrecognized flag) errors and exits 1 (#2744 repro)');
    } else {
      fail(`dedup-tracker --check should error and exit 1 with an "unrecognized flag" message: ${formatRunFailure()}`);
    }
    if (readFileSync(tracker, 'utf-8') === seedTracker) {
      pass('dedup-tracker --check does NOT run the live write path — tracker untouched (#2744)');
    } else {
      fail('dedup-tracker --check mutated the tracker — the #2744 bug is still live');
    }

    // CodeRabbit (#2746): --help combined with an unrecognized flag must
    // still reject — unknown-flag validation has to run before --help
    // short-circuits, otherwise `dedup-tracker.mjs --help --check` would
    // exit 0 instead of erroring.
    writeFileSync(tracker, seedTracker);
    const mixedResult = run(NODE, ['src/cli/tracker/dedup.mjs', '--help', '--check'], { env });
    const mixedFailure = lastRunFailure();
    if (mixedResult === null && mixedFailure?.status === 1 && /unrecognized flag/i.test(mixedFailure.stderr)
        && !/Usage:/.test(mixedFailure.stdout || '')) {
      pass('dedup-tracker --help --check still rejects the unrecognized flag (#2746)');
    } else {
      fail(`dedup-tracker --help+--check should still error, not exit clean: ${formatRunFailure()}`);
    }
    if (readFileSync(tracker, 'utf-8') === seedTracker) {
      pass('dedup-tracker --help --check does NOT run the live write path — tracker untouched (#2746)');
    } else {
      fail('dedup-tracker --help --check mutated the tracker — the #2746 ordering bug is still live');
    }

    // Regression: --dry-run must still work exactly as before (previews,
    // does not write).
    writeFileSync(tracker, seedTracker);
    const dryRunResult = run(NODE, ['src/cli/tracker/dedup.mjs', '--dry-run'], { env });
    if (dryRunResult === null) {
      fail('dedup-tracker.mjs --dry-run crashed after the flag-validation fix');
    } else if (readFileSync(tracker, 'utf-8') === seedTracker) {
      pass('dedup-tracker --dry-run still previews without writing (regression)');
    } else {
      fail('dedup-tracker --dry-run wrote to the tracker — regression');
    }

    // Regression: no-flags (real run) must still merge the exact duplicate.
    writeFileSync(tracker, seedTracker);
    const liveResult = run(NODE, ['src/cli/tracker/dedup.mjs'], { env });
    if (liveResult === null) {
      fail('dedup-tracker.mjs (no flags) crashed after the flag-validation fix');
    } else {
      const engineerRows = readFileSync(tracker, 'utf-8').split('\n').filter(l => l.includes('| Engineer |'));
      if (engineerRows.length === 1 && engineerRows[0].includes('4.2/5')) {
        pass('dedup-tracker (no flags) still merges an exact duplicate live (regression)');
      } else {
        fail(`dedup-tracker (no flags) live-run regression: ${engineerRows.length} Engineer rows`);
      }
    }
  } finally {
    rmSync(flagTmp, { recursive: true, force: true });
  }
} catch (e) {
  fail(`dedup-tracker flag validation tests crashed: ${e.message}`);
}

// ── DEDUP BLIND-VIA CHANNEL KEY: NON-LATIN AGENCIES (#2393) ──────────────
// Unknown-employer rows (Company `?`) group by their Via channel. dedup-tracker
// keyed that group with the file-local normalizeCompany(), which strips
// [^a-z0-9] — so リクルート and パーソル both keyed to '' and two genuinely
// separate agency submissions for one role landed in the same cluster, and the
// lower-scored row was DELETED. merge-tracker already compares Via with the
// Unicode-aware normalizeVia(); dedup must use the same key. A same-agency
// re-blast must still collapse, otherwise the fix would just be "never merge".
console.log('\n🧪 Testing dedup blind-via channel key with non-Latin agencies (#2393)...');
try {
  const viaDedupTmp = mkdtempSync(join(tmpdir(), 'scope-dedup-via-'));
  try {
    mkdirSync(join(viaDedupTmp, 'data'));
    const tracker = join(viaDedupTmp, 'data', 'applications.md');
    writeFileSync(tracker,
      '# Applications Tracker\n\n' +
      '| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |\n' +
      '|---|------|---------|-----|------|-------|--------|-----|--------|-------|\n' +
      // (a) Same role, unknown employer, two DIFFERENT non-Latin agencies —
      // two real submissions, both must survive.
      '| 61 | 2026-03-01 | ? | リクルート | Backend Engineer, Payments Platform | 4.0/5 | Evaluated | ❌ | [61](../reports/061-blind-a.md) | first agency |\n' +
      '| 62 | 2026-03-02 | ? | パーソル | Backend Engineer, Payments Platform | 4.1/5 | Evaluated | ❌ | [62](../reports/062-blind-b.md) | second agency |\n' +
      // (b) Symmetric case: a via-less blind row must not collide with a
      // non-Latin agency just because both used to key to ''.
      '| 63 | 2026-03-03 | ? | — | Frontend Engineer, Checkout | 3.8/5 | Evaluated | ❌ | [63](../reports/063-blind-c.md) | no agency named |\n' +
      '| 64 | 2026-03-04 | ? | リクルート | Frontend Engineer, Checkout | 4.2/5 | Evaluated | ❌ | [64](../reports/064-blind-d.md) | agency listing |\n' +
      // (c) Control: the SAME agency re-blasting one listing is a genuine
      // duplicate and must still collapse to the higher-scored row.
      '| 65 | 2026-03-05 | ? | Hays | Data Engineer, Warehouse | 3.5/5 | Evaluated | ❌ | [65](../reports/065-blind-e.md) | first sighting |\n' +
      '| 66 | 2026-03-06 | ? | Hays | Data Engineer, Warehouse | 4.4/5 | Evaluated | ❌ | [66](../reports/066-blind-f.md) | same agency re-blast |\n');

    const r = run(NODE, ['src/cli/tracker/dedup.mjs'], { env: { ...process.env, SCOPE_TRACKER: tracker, SCOPE_DB: join(dirname(tracker), 'scope-test') } });
    if (r === null) {
      fail('dedup-tracker.mjs crashed during blind-via channel key test (#2393)');
    } else {
      const out = readFileSync(tracker, 'utf-8');

      const paymentsRows = out.split('\n').filter(l => l.includes('Backend Engineer, Payments Platform'));
      if (paymentsRows.length === 2
          && paymentsRows.some(l => l.includes('リクルート'))
          && paymentsRows.some(l => l.includes('パーソル'))) {
        pass('dedup-tracker keeps two blind rows submitted via different non-Latin agencies (#2393)');
      } else {
        fail(`dedup-tracker collapsed distinct non-Latin agency channels: ${paymentsRows.length} Payments Platform rows`);
      }

      const checkoutRows = out.split('\n').filter(l => l.includes('Frontend Engineer, Checkout'));
      if (checkoutRows.length === 2
          && checkoutRows.some(l => l.includes('リクルート'))
          && checkoutRows.some(l => l.includes('| — |'))) {
        pass('dedup-tracker keeps a via-less blind row separate from a non-Latin agency row (#2393)');
      } else {
        fail(`dedup-tracker collapsed a via-less blind row into an agency channel: ${checkoutRows.length} Checkout rows`);
      }

      const warehouseRows = out.split('\n').filter(l => l.includes('Data Engineer, Warehouse'));
      if (warehouseRows.length === 1 && warehouseRows[0].includes('4.4/5')) {
        pass('dedup-tracker still collapses a same-agency re-blast of one blind listing (#2393)');
      } else {
        fail(`dedup-tracker same-agency blind dedup broken: ${warehouseRows.length} Warehouse rows`);
      }
    }
  } finally {
    rmSync(viaDedupTmp, { recursive: true, force: true });
  }
} catch (e) {
  fail(`dedup blind-via channel key tests crashed (#2393): ${e.message}`);
}

// ── DEDUP ORDINARY COMPANY KEY: NON-LATIN COMPANIES (#2429) ──
// The sibling of the blind-via case directly above, on the path that runs for
// every normal row. #2429 made tracker-utils.mjs's normalizeCompany
// Unicode-aware and merge-tracker/set-status inherited it, but dedup-tracker
// carried its own local [^a-z0-9] copy, so two DIFFERENT companies written in
// a non-Latin script both keyed to '' and one row was deleted outright.
// Controls: punctuation/spacing variants of one Latin employer must still
// merge, and two distinct Latin employers must still stay apart.
console.log('\n🧪 Testing dedup company key with non-Latin companies (#2429)...');
try {
  const coDedupTmp = mkdtempSync(join(tmpdir(), 'scope-dedup-company-'));
  try {
    mkdirSync(join(coDedupTmp, 'data'));
    const tracker = join(coDedupTmp, 'data', 'applications.md');
    writeFileSync(tracker,
      '# Applications Tracker\n\n' +
      '| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |\n' +
      '|---|------|---------|-----|------|-------|--------|-----|--------|-------|\n' +
      // (a) Two DIFFERENT non-Latin employers, same role — two real
      // applications, both must survive.
      '| 71 | 2026-04-01 | アクメ株式会社 | — | Backend Engineer | 4.2/5 | Evaluated | ❌ | [71](../reports/071-a.md) | first company |\n' +
      '| 72 | 2026-04-02 | グロベックス合同会社 | — | Backend Engineer | 3.0/5 | Evaluated | ❌ | [72](../reports/072-b.md) | different company |\n' +
      // (b) Control: presentation variants of ONE Latin employer still merge.
      '| 73 | 2026-04-03 | Acme (Inc.) | — | Data Engineer | 3.1/5 | Evaluated | ❌ | [73](../reports/073-c.md) | punctuated |\n' +
      '| 74 | 2026-04-04 | Acme Inc | — | Data Engineer | 4.5/5 | Evaluated | ❌ | [74](../reports/074-d.md) | same employer |\n' +
      // (c) Control: two distinct Latin employers still stay apart.
      '| 75 | 2026-04-05 | Globex | — | Platform Engineer | 3.9/5 | Evaluated | ❌ | [75](../reports/075-e.md) | one |\n' +
      '| 76 | 2026-04-06 | Initech | — | Platform Engineer | 4.0/5 | Evaluated | ❌ | [76](../reports/076-f.md) | another |\n');

    const r = run(NODE, ['src/cli/tracker/dedup.mjs'], { env: { ...process.env, SCOPE_TRACKER: tracker, SCOPE_DB: join(dirname(tracker), 'scope-test') } });
    if (r === null) {
      fail('dedup-tracker.mjs crashed during non-Latin company key test (#2429)');
    } else {
      const out = readFileSync(tracker, 'utf-8');

      const backendRows = out.split('\n').filter(l => l.includes('Backend Engineer'));
      if (backendRows.length === 2
          && backendRows.some(l => l.includes('アクメ株式会社'))
          && backendRows.some(l => l.includes('グロベックス合同会社'))) {
        pass('dedup-tracker keeps two distinct non-Latin companies apart (#2429)');
      } else {
        fail(`dedup-tracker merged distinct non-Latin companies: ${backendRows.length} Backend Engineer rows`);
      }

      const dataRows = out.split('\n').filter(l => l.includes('Data Engineer'));
      if (dataRows.length === 1 && dataRows[0].includes('4.5/5')) {
        pass('dedup-tracker still merges punctuation variants of one Latin employer (#2429)');
      } else {
        fail(`dedup-tracker Latin punctuation merge broken: ${dataRows.length} Data Engineer rows`);
      }

      const platformRows = out.split('\n').filter(l => l.includes('Platform Engineer'));
      if (platformRows.length === 2) {
        pass('dedup-tracker still keeps two distinct Latin employers apart (#2429)');
      } else {
        fail(`dedup-tracker merged distinct Latin employers: ${platformRows.length} Platform Engineer rows`);
      }
    }
  } finally {
    rmSync(coDedupTmp, { recursive: true, force: true });
  }
} catch (e) {
  fail(`dedup company key tests crashed (#2429): ${e.message}`);
}

