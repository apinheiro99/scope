// tests/compliance-jurisdiction-signals.test.ts — interview/plan's research
// check (#2096), protected-grounds question detection (#2030), immigration-
// status requirement overreach (#2033), jurisdiction-prohibited content
// signal (#2018), and check-table-freshness.ts's wiring + read-only fs
// import boundary.
//
// Extracted verbatim from test-all.mjs (Taiga SCOPE Story #2 / Task #14).
import { existsSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { pass, fail, ROOT } from './helpers.mjs';

// Local to this suite (mirrors test-all.mjs's own readFile helper): reads a
// file relative to ROOT, transparently following a one-line "../relative/path"
// symlink-style redirect content if present.
function readFile(path) {
  const fullPath = join(ROOT, path);
  let content = readFileSync(fullPath, 'utf-8');
  if (content.trim().startsWith('..') && content.trim().split('\n').length === 1) {
    const target = join(dirname(fullPath), content.trim());
    if (existsSync(target)) {
      content = readFileSync(target, 'utf-8');
    }
  }
  return content;
}

// Module-level in test-all.mjs (read once, never reassigned — const, defined
// far earlier in the monolith); reproduced locally so this suite is
// self-contained.
const applyMode = readFile('modes/apply.md');
const ofertaMode = readFile('modes/oferta.md');

// ── 64. PLAN-SOURCED-QUESTION RESEARCH CHECK (#2096) ────────────
// interview-prep.md's Step 1 sourced-question research and interview/practice.md's
// reactive mid-session reuse of it were already wired together; interview/plan.md
// was the one mode of the three with no equivalent step before Block 4's
// behavioral-story mapping. Pins the research-check section, the reuse-existing-file
// rule, the tagging discipline cross-reference, and the sparse-intel honesty rule.

console.log('\n66. interview/plan research check before Block 4 (#2096)');

try {
  const planMode = readFile('modes/interview/plan.md');
  const planFlat = planMode.replace(/\s+/g, ' ');

  if (planFlat.includes('Research check — before drafting Block 4')) {
    pass('interview/plan has the "Research check — before drafting Block 4" section (#2096)');
  } else {
    fail('interview/plan missing the "Research check — before drafting Block 4" section');
  }

  if (
    planFlat.includes('interview-prep/{company-slug}-{role-slug}.md') &&
    planFlat.includes('never re-search work that\'s already been done and cited')
  ) {
    pass('interview/plan reuses an existing interview-prep file instead of re-searching');
  } else {
    fail('interview/plan missing the reuse-existing-research-file rule');
  }

  if (
    planFlat.includes('`interview-prep.md`\'s "Step 1 — Research" WebSearch queries') &&
    planFlat.includes('[inferred from JD]')
  ) {
    pass('interview/plan cross-references interview-prep.md Step 1 queries and the [inferred from JD] tag convention (no duplicated query table)');
  } else {
    fail('interview/plan missing the interview-prep.md Step 1 cross-reference or the [inferred from JD] tag convention');
  }

  if (planFlat.includes('If the search genuinely yields nothing') && planFlat.includes('partial-but-honest')) {
    pass('interview/plan states the honest-if-nothing-found fallback (partial-but-honest, not perfect-or-nothing)');
  } else {
    fail('interview/plan missing the honest sparse-intel fallback');
  }

  if (planFlat.includes('When company-intel is thin mid-session')) {
    pass('interview/plan cross-references practice.md\'s reactive research path instead of duplicating it');
  } else {
    fail('interview/plan missing the cross-reference to practice.md\'s reactive research path');
  }

  if (planFlat.includes('Check for real reported questions before Block 4') && planFlat.includes('Never generate fake company intel')) {
    pass('interview/plan Rules section reinforces the research check alongside the existing "never fake intel" rule');
  } else {
    fail('interview/plan Rules section missing the research-check rule or its tie-in to "never fake intel"');
  }
} catch (e) {
  fail(`interview/plan research-check wiring check (#2096): ${e.message}`);
}

console.log('\n67. Protected-grounds question detection (#2030)');

// --- interview-redflag protected-grounds signal (#2030) ---
{
  // 1. Jurisdiction table exists, parses as YAML (UTF-8 — the JP row carries
  //    Japanese terms that must survive the parse), and both seeds are complete
  const pgPath = join(ROOT, 'templates', 'protected-grounds.yml');
  if (!existsSync(pgPath)) {
    fail('templates/protected-grounds.yml missing (#2030)');
  } else {
    try {
      const { load } = await import('js-yaml');
      const pgRaw = readFileSync(pgPath, 'utf-8');
      const pg = load(pgRaw);
      const rows = Array.isArray(pg?.protected_grounds) ? pg.protected_grounds : [];
      const completeRow = (r) =>
        r &&
        typeof r.jurisdiction === 'string' &&
        typeof r.jurisdiction_name === 'string' &&
        Array.isArray(r.grounds) && r.grounds.length > 0 &&
        r.grounds.every((g) => g && typeof g.topic === 'string' && g.topic.length > 0) &&
        typeof r.legal_basis === 'string' && r.legal_basis.length > 0 &&
        Array.isArray(r.sources) && r.sources.length > 0 &&
        typeof r.as_of === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.as_of);
      const caOn = rows.find((r) => r?.jurisdiction === 'CA-ON');
      const jp = rows.find((r) => r?.jurisdiction === 'JP');
      const caOnTopics = (caOn?.grounds || []).map((g) => g?.topic || '');
      const jpTopics = (jp?.grounds || []).map((g) => g?.topic || '');
      if (
        completeRow(caOn) && caOn.grounds.length === 16 &&
        caOnTopics.some((t) => /gender identity/i.test(t)) &&
        caOnTopics.some((t) => /gender expression/i.test(t)) &&
        caOn.legal_basis.includes('5(1)') && caOn.legal_basis.includes('24(1)') &&
        caOn.grounds.some((g) => Array.isArray(g.legitimate_contexts) && g.legitimate_contexts.length > 0) &&
        completeRow(jp) && jp.grounds.length === 14 &&
        // literal Japanese terms must survive YAML parsing as UTF-8
        jpTopics.some((t) => t.includes('本籍')) &&
        jpTopics.some((t) => t.includes('尊敬する人物')) &&
        jp.legal_basis.includes('5-5') && jp.legal_basis.includes('141')
      ) {
        pass('protected-grounds.yml parses; CA-ON seed complete (16 OHRC s.5(1) grounds incl. gender identity/expression, s.24(1) contexts) and JP seed complete (14-item MHLW list, Japanese terms 本籍/尊敬する人物 survive UTF-8 parse, art. 5-5 + 告示141 basis) — grounds, legal_basis, sources, quoted as_of (#2030)');
      } else {
        fail('protected-grounds.yml seed rows incomplete — need CA-ON with exactly 16 grounds (incl. gender identity + gender expression, s.5(1)/s.24(1) basis, per-ground legitimate_contexts) and JP with exactly 14 grounds carrying Japanese terms (本籍, 尊敬する人物) + English glosses, art. 5-5 + guideline 141 basis; both with sources and quoted as_of dates (#2030)');
      }
      if (
        pgRaw.includes('CONTRIBUTION RULE') &&
        pgRaw.includes('NOT LEGAL ADVICE') &&
        pgRaw.includes('EEOC') &&
        pgRaw.includes('Equality Act') &&
        pgRaw.includes('AGG')
      ) {
        pass('protected-grounds.yml header documents the contribution rule + not-legal-advice register and lists candidate rows (EEOC, UK Equality Act, DE AGG) as comments only (#2030)');
      } else {
        fail('protected-grounds.yml header missing the contribution rule, not-legal-advice note, and/or the commented candidate rows (EEOC / Equality Act / AGG) (#2030)');
      }
    } catch (e) {
      fail(`templates/protected-grounds.yml does not parse as YAML: ${e.message} (#2030)`);
    }
  }

  // 2. interview-redflag Step 2c: jurisdiction derivation, reuse of the
  //    existing evidence-tier/scoring/verdict machinery (no new verdict
  //    system), legitimate_contexts honesty, no-intent-inference rule
  const redflagMode = readFile('modes/interview-redflag.md');
  const pgStart = redflagMode.indexOf('## Step 2c');
  const pgEnd = redflagMode.indexOf('## Step 3', Math.max(pgStart, 0));
  const pgSection = pgStart >= 0 && pgEnd > pgStart ? redflagMode.slice(pgStart, pgEnd) : '';
  if (
    pgSection.includes('templates/protected-grounds.yml') &&
    pgSection.includes('config/profile.yml') &&
    pgSection.includes('skip this step entirely') &&
    pgSection.includes('does not create a new verdict system') &&
    pgSection.includes('exactly like the four existing signals') &&
    pgSection.includes('+1 for one session, +2 for 2+ sessions') &&
    pgSection.includes('blacklist-suggestion') &&
    pgSection.includes('legitimate_contexts') &&
    pgSection.includes('names that context instead of flagging cleanly') &&
    pgSection.includes('no sentiment or intent inference') &&
    pgSection.includes('not legal advice') &&
    pgSection.includes('Render in {language.output}') &&
    redflagMode.includes('| Protected-grounds questions (Step 2c) |') &&
    redflagMode.includes('5 signal types × 2')
  ) {
    pass('interview-redflag Step 2c pins jurisdiction derivation from config/profile.yml, skip-when-no-row, reuse of existing evidence tiers + scoring (+1/+2) + verdict tiers + #1856 blacklist bridge, legitimate_contexts honesty, no-intent-inference, not-legal-advice, i18n rendering, and the aggregated signal-table row (#2030)');
  } else {
    fail('interview-redflag Step 2c missing/incomplete — needs table + profile.yml jurisdiction derivation, skip-when-no-row rule, existing-machinery reuse (no new verdict system; +1/+2 aggregation; blacklist-suggestion bridge), legitimate_contexts honesty, no sentiment/intent inference, not-legal-advice note, {language.output} rendering, signals-table row, updated 5-signal max (#2030)');
  }

  // 3. Phrasing discipline holds in the report-facing text: the rendered
  //    templates may DESCRIBE statutes and list banned formulations as
  //    banned, but must never direct a legality verdict at the interviewer
  //    or the question itself. Scan only rendered-output surfaces — the
  //    Step 2c blockquote template plus the Step 5 protected-grounds output
  //    block — with a clause-directed regex that skips statute descriptions.
  const pgQuoteLines = pgSection.split('\n').filter((l) => l.trimStart().startsWith('>'));
  const out5Start = redflagMode.indexOf('### Protected-grounds questions');
  const out5End = out5Start >= 0 ? redflagMode.indexOf('```', out5Start) : -1;
  const out5Lines = out5Start >= 0 && out5End > out5Start ? redflagMode.slice(out5Start, out5End).split('\n') : [];
  const pgFacing = [...pgQuoteLines, ...out5Lines];
  // Clause-directed only: requires an asserting subject+copula frame, so the
  // template's own banned-examples list ('never "...discrimination occurred"')
  // and statute descriptions ("prohibits...", "protected under...") never
  // false-positive — the #2029 approach.
  const pgAssertive = pgFacing.filter((l) =>
    /(the interviewer|this question) (was|is|has been) (illegal|unlawful|discriminatory|discriminating|breaking the law)/i.test(l)
  );
  if (pgSection && pgQuoteLines.length >= 1 && out5Lines.length >= 1 && pgAssertive.length === 0) {
    pass('protected-grounds report-facing templates state topic + legal context only — no clause-directed "was illegal"/"discrimination occurred" verdicts in blockquote or output block (#2030)');
  } else {
    fail(`protected-grounds phrasing discipline broken: ${pgAssertive.length ? `verdict-directed phrasing in rendered template: ${pgAssertive[0].trim().slice(0, 80)}` : 'expected a blockquote template in Step 2c and a "### Protected-grounds questions" output block in Step 5'} (#2030)`);
  }
}

// ── 68. Immigration-status requirement overreach (#2033) ────────

console.log('\n68. Immigration-status requirement overreach (#2033)');

// --- immigration-status requirement overreach (#2033): table + oferta Block G + apply Step 5d ---
{
  // 1. Table exists, parses as YAML, both seeds complete — INCLUDING a
  //    non-empty lawful_screening_contrast on EVERY row (the field that
  //    encodes the authorization-vs-status line; a row without it is invalid)
  //    — and the header carries the contribution rule.
  const isPath = join(ROOT, 'templates', 'immigration-status-requirements.yml');
  if (!existsSync(isPath)) {
    fail('templates/immigration-status-requirements.yml missing (#2033)');
  } else {
    try {
      const { load } = await import('js-yaml');
      const isRaw = readFileSync(isPath, 'utf-8');
      const isTable = load(isRaw);
      const rows = Array.isArray(isTable?.entries) ? isTable.entries : [];
      const completeRow = (r) =>
        r &&
        typeof r.jurisdiction === 'string' &&
        typeof r.jurisdiction_name === 'string' &&
        Array.isArray(r.prohibited_requirement_patterns) && r.prohibited_requirement_patterns.length > 0 &&
        r.prohibited_requirement_patterns.every((p) => p && typeof p.pattern === 'string' && typeof p.guidance === 'string') &&
        typeof r.lawful_screening_contrast === 'string' && r.lawful_screening_contrast.trim().length > 0 &&
        typeof r.exceptions === 'string' && r.exceptions.length > 0 &&
        typeof r.legal_basis === 'string' && r.legal_basis.length > 0 &&
        typeof r.enforcement_notes === 'string' && r.enforcement_notes.length > 0 &&
        Array.isArray(r.sources) && r.sources.length > 0 &&
        typeof r.as_of === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.as_of);
      const us = rows.find((r) => r?.jurisdiction === 'US');
      const caOn = rows.find((r) => r?.jurisdiction === 'CA-ON');
      if (
        rows.every(completeRow) &&
        completeRow(us) && us.legal_basis.includes('1324b') &&
        us.lawful_screening_contrast.includes('Are you authorized to work in the United States?') &&
        us.lawful_screening_contrast.includes('Will you now or in the future require sponsorship') &&
        us.exceptions.includes('government contract') && /ITAR/.test(us.exceptions) &&
        us.enforcement_notes.includes('19 IER settlements') && us.enforcement_notes.includes('Facebook') &&
        completeRow(caOn) && caOn.legal_basis.includes('s.5(1)') && caOn.legal_basis.includes('Haseeb') &&
        caOn.lawful_screening_contrast.includes('Are you legally authorized to work in Canada?') &&
        caOn.exceptions.includes('s.16') &&
        caOn.prohibited_requirement_patterns.some((p) => /permanently/i.test(p.pattern))
      ) {
        // header checks kept separate for a useful failure message
        if (
          isRaw.includes('CONTRIBUTION RULE') &&
          isRaw.includes('no entry without a citable legal source') &&
          isRaw.includes('lawful_screening_contrast') &&
          isRaw.includes('right-to-work') &&
          isRaw.includes('free-movement')
        ) {
          pass('immigration-status-requirements.yml parses with both verified seeds (US §1324b + CA-ON Haseeb), non-empty lawful_screening_contrast on every row, and the header contribution rule + candidate rows as comments (#2033)');
        } else {
          fail('immigration-status-requirements.yml header missing the contribution rule (source + as_of + mandatory lawful_screening_contrast) or the commented candidate rows (UK right-to-work / EU free-movement) (#2033)');
        }
      } else {
        fail('immigration-status-requirements.yml seed rows incomplete — need US (§1324b basis, both IER-approved questions in lawful_screening_contrast, government-contract + ITAR notes in exceptions, IER settlements + Facebook in enforcement_notes) and CA-ON (s.5(1) + Haseeb basis, authorization contrast, s.16 exceptions, permanence proxy pattern); every row needs a non-empty lawful_screening_contrast and quoted as_of (#2033)');
      }
    } catch (e) {
      fail(`templates/immigration-status-requirements.yml does not parse as YAML: ${e.message} (#2033)`);
    }
  }

  // 2. Mode section structure: oferta signal (jurisdiction derivation,
  //    exceptions honesty, ITAR note) + apply step (status-vs-authorization
  //    rule, never-auto-answer guarantees).
  const ofertaNow = readFile('modes/oferta.md');
  const applyNow = readFile('modes/apply.md');
  const sigStart = ofertaNow.indexOf('**11. Immigration-Status Requirement Overreach**');
  const sigEnd = ofertaNow.indexOf('### Output format:', Math.max(sigStart, 0));
  const sigSection = sigStart >= 0 && sigEnd > sigStart ? ofertaNow.slice(sigStart, sigEnd) : '';
  if (
    sigSection.includes('templates/immigration-status-requirements.yml') &&
    sigSection.includes('config/profile.yml') &&
    sigSection.includes('this signal is not evaluated; say nothing') &&
    sigSection.includes('names the claimed hook instead of flagging cleanly') &&
    sigSection.includes('15 CFR 772.1 / 22 CFR 120.15') &&
    sigSection.includes('unlawful unless required by law, regulation, executive order, or government contract for this position') &&
    sigSection.includes('⚠️ **Immigration-status requirement signal:**') &&
    sigSection.includes('not legal advice') &&
    sigSection.includes('Render in {language.output}')
  ) {
    pass('oferta Block G immigration-status signal pins jurisdiction derivation, skip-when-no-row, exceptions honesty (named hook instead of clean flag), the ITAR/EAR US-person note, statute-fact phrasing, and the not-legal-advice close (#2033)');
  } else {
    fail('oferta Block G immigration-status signal missing/incomplete — needs table + profile.yml jurisdiction derivation, skip-when-no-row, exceptions honesty, ITAR/EAR note, statute-fact phrasing, {language.output} rendering, not-legal-advice note (#2033)');
  }

  const stepStart = applyNow.indexOf('## Step 5d — Immigration-status screening check');
  const stepEnd = applyNow.indexOf('**Applying to several roles', Math.max(stepStart, 0));
  const stepSection = stepStart >= 0 && stepEnd > stepStart ? applyNow.slice(stepStart, stepEnd) : '';
  if (
    stepSection.includes('templates/immigration-status-requirements.yml') &&
    stepSection.includes('immigration STATUS rather than work AUTHORIZATION') &&
    stepSection.includes('⚠️ **Immigration-status screening warning:**') &&
    stepSection.includes('Never auto-answer the question, never auto-skip it, never block') &&
    stepSection.includes('Haseeb') &&
    stepSection.includes('Acme Corp') &&
    stepSection.includes('not legal advice')
  ) {
    pass('apply Step 5d warns before a status-screening question is answered — status-vs-authorization rule, Haseeb proxy worked example (fictional Acme Corp), never-auto-answer/skip/block, not-legal-advice (#2033)');
  } else {
    fail('apply mode missing Step 5d immigration-status screening check or its status-vs-authorization rule / Haseeb proxy example / never-auto-answer guarantees (#2033)');
  }

  // 3. Phrasing discipline, scoped to rendered-output surfaces (the report
  //    blockquote templates) with a clause-directed regex — statute
  //    descriptions ("unlawful unless required by law...") pass; assertions
  //    directed at the employer do not (the #2029/#2031 approach).
  const facingLines = (sigSection + '\n' + stepSection)
    .split('\n')
    .filter((l) => l.trimStart().startsWith('>'));
  const assertive = facingLines.filter((l) =>
    /(this employer|the employer) (is|was|has been) (discriminating|breaking the law|violating|committing)/i.test(l)
  );
  if (sigSection && stepSection && facingLines.length >= 2 && assertive.length === 0) {
    pass('immigration-status rendered templates state posting/form facts + statute context only — no clause-directed "the employer is discriminating/breaking the law" assertions (#2033)');
  } else {
    fail(`immigration-status phrasing discipline broken: ${assertive.length ? `employer-directed assertion in rendered template: ${assertive[0].trim().slice(0, 80)}` : 'expected blockquote templates in both the oferta signal and apply Step 5d'} (#2033)`);
  }

  // 4. NEGATIVE pin (unique to this member): the mode text must explicitly
  //    state that lawful authorization/sponsorship screening questions are
  //    NOT flagged. If either literal disappears, the signal has lost the
  //    authorization-vs-status line — the whole member hinges on it.
  if (
    sigSection.includes('are NOT flagged by this signal, ever') &&
    stepSection.includes('generate NO warning from this step — ever') &&
    stepSection.includes('Will you now or in the future require sponsorship for employment visa status?')
  ) {
    pass('negative pin holds: both mode surfaces explicitly state that authorization/sponsorship screening questions are never flagged (#2033)');
  } else {
    fail('negative pin broken: mode text no longer explicitly states that lawful authorization/sponsorship questions are NOT flagged ("are NOT flagged by this signal, ever" / "generate NO warning from this step — ever") (#2033)');
  }
}

// ── 69. Jurisdiction-prohibited content signal (#2018) ─────────

console.log('\n69. Jurisdiction-prohibited content signal (#2018)');

// --- jurisdiction-prohibited content signal (#2018): table + oferta Block G + apply Step 5c ---
{
  try {
    const { load } = await import('js-yaml');
    const tableSrc = readFile('templates/jurisdiction-prohibited-content.yml');
    const table = load(tableSrc);
    const entries = Array.isArray(table?.entries) ? table.entries : [];
    const byKey = Object.fromEntries(entries.map((e) => [e.jurisdiction, e]));
    const entryOk = (e) =>
      e && typeof e.prohibited === 'string' && typeof e.matching === 'string' &&
      typeof e.legal_basis === 'string' && typeof e.effective === 'string' &&
      Array.isArray(e.sources) && e.sources.length > 0;
    const caOn = byKey['CA-ON'];
    const usCa = byKey['US-CA'];
    if (
      entryOk(caOn) && caOn.prohibited.includes('Canadian experience') && caOn.effective === '2026-01-01' &&
      entryOk(usCa) && usCa.prohibited.toLowerCase().includes('salary history') && usCa.effective === '2018-01-01' &&
      tableSrc.includes('no entry without a citable legal source')
    ) {
      pass('jurisdiction-prohibited-content.yml parses with both verified seed entries, sources, and the contribution rule (#2018)');
    } else {
      fail('jurisdiction-prohibited-content.yml missing/incomplete seed entries (CA-ON, US-CA) or contribution rule (#2018)');
    }
  } catch (e) {
    fail(`templates/jurisdiction-prohibited-content.yml failed to load/parse as YAML: ${e.message} (#2018)`);
  }

  if (
    ofertaMode.includes('**12. Jurisdiction-Prohibited Content**') &&
    ofertaMode.includes('templates/jurisdiction-prohibited-content.yml') &&
    ofertaMode.includes('⚠️ **Jurisdiction-prohibited content signal:**') &&
    ofertaMode.includes('not legal advice') &&
    ofertaMode.includes('never naive keyword matching')
  ) {
    pass('oferta Block G signal 10 reads the jurisdiction table with agent-judged matching and a not-legal-advice note (#2018)');
  } else {
    fail('oferta Block G missing the jurisdiction-prohibited content signal, table reference, or not-legal-advice note (#2018)');
  }

  if (
    applyMode.includes('## Step 5c — Jurisdiction-prohibited content check') &&
    applyMode.includes('templates/jurisdiction-prohibited-content.yml') &&
    applyMode.includes('⚠️ **Prohibited-content warning:**') &&
    applyMode.includes('not obligated to answer') &&
    applyMode.includes('Never auto-answer the field, never auto-skip it, never block')
  ) {
    pass('apply Step 5c warns before the candidate answers a prohibited form field — warn-only, candidate decides (#2018)');
  } else {
    fail('apply mode missing Step 5c prohibited-content warning or its never-auto-answer/skip/block guarantees (#2018)');
  }

  // Phrasing discipline (#2018): the new mode text states verifiable facts about
  // the posting/form only. Outside the explicit "never assert ..." guidance
  // sentence, the new sections must not contain employer-lawbreaking language.
  const signal9 = ofertaMode.slice(
    ofertaMode.indexOf('**12. Jurisdiction-Prohibited Content**'),
    ofertaMode.indexOf('**13. Pay-Transparency Range-Width Check**')
  );
  const step5c = applyMode.slice(
    applyMode.indexOf('## Step 5c — Jurisdiction-prohibited content check'),
    applyMode.indexOf('**Applying to several roles')
  );
  const allowedGuidance = /assert that the employer is breaking the law or committing a violation/g;
  const residue = (signal9 + '\n' + step5c).replace(allowedGuidance, '');
  if (
    signal9.length > 0 && step5c.length > 0 &&
    !/illegal|violat|breaking the law|lawbreak/i.test(residue)
  ) {
    pass('jurisdiction-prohibited sections keep phrasing discipline — no employer-lawbreaking assertions outside the guidance sentence (#2018)');
  } else {
    fail('jurisdiction-prohibited sections contain employer-lawbreaking language outside the "never assert" guidance (#2018)');
  }
}

// check-table-freshness.ts's own --self-test (invoked above via the
// CLI-check table) covers discovery shapes, finding semantics, date-math
// boundaries, and malformed-date handling on its own fixtures. This section
// pins the wiring: the script ships, updates, is documented — and stays
// strictly read-only (it reports stale jurisdiction rows; it must never be
// able to "fix" them, or any other file, itself).

console.log('\n70. Table-freshness validator wiring + read-only boundary (#2036)');

try {
  const freshnessSrc = readFile('scripts/validation/check-table-freshness.ts');

  const pkg = JSON.parse(readFile('package.json'));
  if (pkg.scripts && pkg.scripts.freshness === 'node scripts/validation/check-table-freshness.ts') {
    pass('package.json exposes npm run freshness');
  } else {
    fail('package.json missing the freshness script entry');
  }

  const scriptsDoc = readFile('docs/ARCHITECTURE.md');
  if (scriptsDoc.includes('## check-table-freshness') && scriptsDoc.includes('--max-age-months')) {
    pass('docs/ARCHITECTURE.md documents check-table-freshness (section + threshold flag)');
  } else {
    fail('docs/ARCHITECTURE.md missing the check-table-freshness section');
  }
  if (/`review-due` alone never fails the run/.test(scriptsDoc)) {
    pass('docs/ARCHITECTURE.md documents the CI-friendly exit-code semantics (expired=1, review-due alone=0)');
  } else {
    fail('docs/ARCHITECTURE.md missing the exit-code semantics for check-table-freshness');
  }

  // Read-only import boundary: the ONLY fs capabilities the script may hold
  // are readFileSync / readdirSync / existsSync. No write-capable named
  // imports, no fs/promises, no require(), no dynamic import of fs — so a
  // future edit that adds a write path fails CI instead of shipping quietly.
  const FS_READ_WHITELIST = new Set(['readFileSync', 'readdirSync', 'existsSync']);
  const fsImports = [...freshnessSrc.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"](?:node:)?fs['"]/g)];
  const fsNames = fsImports.flatMap(m => m[1].split(',').map(s => s.trim()).filter(Boolean));
  const nonWhitelisted = fsNames.filter(n => !FS_READ_WHITELIST.has(n));
  if (fsImports.length > 0 && nonWhitelisted.length === 0) {
    pass('check-table-freshness.ts fs imports are read-only (readFileSync/readdirSync/existsSync only)');
  } else {
    fail(`check-table-freshness.ts fs import boundary violated: ${nonWhitelisted.join(', ') || 'no fs import matched'}`);
  }
  if (!/from\s*['"](?:node:)?fs\/promises['"]/.test(freshnessSrc)) {
    pass('check-table-freshness.ts does not import fs/promises');
  } else {
    fail('check-table-freshness.ts imports fs/promises — write-capable API surface');
  }
  if (!/\brequire\s*\(/.test(freshnessSrc)) {
    pass('check-table-freshness.ts has no require() escape hatch');
  } else {
    fail('check-table-freshness.ts uses require() — bypasses the import whitelist');
  }
  if (!/import\s*\(\s*['"](?:node:)?fs/.test(freshnessSrc)) {
    pass('check-table-freshness.ts has no dynamic fs import');
  } else {
    fail('check-table-freshness.ts dynamically imports fs — bypasses the import whitelist');
  }
  const writeTokens = ['writeFileSync', 'appendFileSync', 'mkdirSync', 'rmSync', 'unlinkSync', 'renameSync', 'createWriteStream', 'copyFileSync'];
  const foundWrite = writeTokens.filter(t => freshnessSrc.includes(t));
  if (foundWrite.length === 0) {
    pass('check-table-freshness.ts contains no write-capable fs tokens');
  } else {
    fail(`check-table-freshness.ts mentions write-capable fs APIs: ${foundWrite.join(', ')}`);
  }
} catch (e) {
  fail(`table-freshness wiring check: ${e.message}`);
}
