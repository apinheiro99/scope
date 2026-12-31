// tests/mode-file-integrity.test.ts — mode-file existence, _shared.md/
// _writing.md split integrity (#1710), _custom.md read-path wiring (#1388),
// SCOPE SKILL.md discovery/routing coverage, apply/expand/email mode
// contracts, application-answers.ts formatter/upsert, and the large
// oferta.md/auto-pipeline.md Block G signal set (liveness gate, research
// budget, geo-mismatch, work-authorization, agency licensing, AI-screening
// disclosure, pay-transparency, minimum-wage, company-type/compensation
// reliability, and more).
//
// Extracted verbatim from test-all.mjs (Taiga SCOPE Story #2 / Task #14).
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { pathToFileURL } from 'url';
import * as yaml from 'js-yaml';
import { pass, fail, warn, run, fileExists, ROOT, NODE } from './helpers.mjs';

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

// ── 8. MODE FILE INTEGRITY ──────────────────────────────────────

console.log('\n8. Mode file integrity');

const expectedModes = [
  '_shared.md', '_profile.template.md', 'oferta.md', 'pdf.md', 'scan.md',
  'batch.md', 'apply.md', 'auto-pipeline.md', 'contacto.md', 'deep.md',
  'ofertas.md', 'pipeline.md', 'project.md', 'tracker.md', 'training.md',
  'interview.md', 'latex.md', 'latex-tex.md', 'email.md', 'add.md', 'titles.md',
  'expand.md', 'discover.md',
  'regional/eu-swe.md',
];

for (const mode of expectedModes) {
  if (fileExists(`modes/${mode}`)) {
    pass(`Mode exists: ${mode}`);
  } else {
    fail(`Missing mode: ${mode}`);
  }
}

// Check _shared.md references _profile.md
const shared = readFile('modes/_shared.md');
if (shared.includes('_profile.md')) {
  pass('_shared.md references _profile.md');
} else {
  fail('_shared.md does NOT reference _profile.md');
}

// --- _shared.md / _writing.md split (#1710) ---
// The split can only relocate content, never edit or drop it. Byte-preservation
// was verified at review time (concatenating the two files reproduced the
// pre-split _shared.md exactly), but a frozen pre-split hash is deliberately NOT
// kept as a permanent guard: it inverts once merged — failing on every
// legitimate future edit to either file, and _shared.md is the most-edited
// prompt file in the repo (a model-tier update fired it two days running). The
// durable invariant is structural instead: each concern lives in exactly ONE
// file, and no mode points at _shared.md for a writing section — the silent-loss
// bug byte-preservation could never catch anyway.
{
  // Each concern lives in exactly ONE file: eval-core headers only in _shared.md,
  // writing headers only in _writing.md (no loss, no duplication, no misplacement).
  // Matched as line-anchored HEADERS (`^## …`) so a prose reference to a section
  // name inside a table cell (e.g. Sources of Truth pointing at `## Writing Style`)
  // isn't mistaken for the section itself.
  const writing = readFile('modes/_writing.md');
  const hasHeader = (src, h) => new RegExp('^' + h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'm').test(src);
  const coreHeaders = ['## Sources of Truth', '## Scoring System', '## Posting Legitimacy', '## Company Type and Compensation', '## Archetype Detection', '## Global Rules'];
  const writingHeaders = ['## Voice DNA', '## Writing Style Calibration', '## Writing Style', '## Professional Writing'];
  const coreOk = coreHeaders.every(h => hasHeader(shared, h) && !hasHeader(writing, h));
  const writingOk = writingHeaders.every(h => hasHeader(writing, h) && !hasHeader(shared, h));
  if (coreOk && writingOk) {
    pass('eval-core sections stay in _shared.md; writing sections live only in _writing.md (#1710)');
  } else {
    fail(`_shared/_writing section placement wrong (#1710): coreOk=${coreOk} writingOk=${writingOk}`);
  }

  // Stale-reference guard: no mode may point at `_shared.md` for a writing
  // section — those references must target `_writing.md` now, or the writing
  // guidance silently vanishes for that mode. This is what byte-preservation
  // alone can't catch.
  const writingRefRe = /_shared\.md[^.\n]{0,40}(Voice DNA|Writing Style|Professional Writing)|(Voice DNA|Writing Style|Professional Writing)[^.\n]{0,40}_shared\.md/;
  const stale = [];
  for (const f of readdirSync(join(ROOT, 'modes'), { recursive: true }).filter(p => typeof p === 'string' && p.endsWith('.md'))) {
    const src = readFile(`modes/${f.split(/[\\/]/).join('/')}`);
    if (writingRefRe.test(src)) stale.push(f);
  }
  if (stale.length === 0) {
    pass('no mode references _shared.md for a writing section — all writing refs point at _writing.md (#1710)');
  } else {
    fail(`modes still reference _shared.md for writing sections (should be _writing.md): ${stale.join(', ')}`);
  }

  // #2006 — cover.md and email.md produce candidate-facing prose, so they load
  // the shared module rather than carrying a thinner local standard. A mode
  // that DELEGATES part of its wording rules to _writing.md and then loses the
  // read directive silently drops those rules: the delegating prose stays,
  // pointing at a file nobody opens. Assert the read, not just the mention.
  //
  // Two shapes count as a read directive, because both are used in modes/:
  // inline ("Read `modes/_writing.md` — …", cover.md) and a bullet inside a
  // "Read:" list (email.md). Matching only the inline form would have called
  // email.md non-compliant while it reads the file perfectly well.
  const WRITING_CONSUMERS = ['modes/cover.md', 'modes/email.md'];
  // The two directive shapes are matched SEPARATELY, and the verb is required
  // in both. Making `Read` optional would let a bare mention satisfy the guard
  // — "Do not read `modes/_writing.md`", or a path in a table cell — so the
  // assertion could stay green after the actual read was deleted, which is the
  // one thing it exists to catch.
  const readsWritingModule = (source) => {
    let inReadList = false;
    for (const line of source.split(/\r?\n/)) {
      // Inline: "Read `modes/_writing.md` — …" (cover.md).
      if (/^\s*Read\b[^\n]*`modes\/_writing\.md`/i.test(line)) return true;
      // Bullet under a "Read:" header (email.md). The list ends at the first
      // non-bullet, non-blank line.
      if (/^\s*Read:\s*$/i.test(line)) { inReadList = true; continue; }
      if (inReadList && /^\s*[-*]\s*`modes\/_writing\.md`/.test(line)) return true;
      if (inReadList && line.trim() && !/^\s*[-*]/.test(line)) inReadList = false;
    }
    return false;
  };
  const missingRead = WRITING_CONSUMERS.filter((path) => !readsWritingModule(readFile(path)));
  if (missingRead.length === 0) {
    pass('cover.md and email.md load modes/_writing.md (#2006)');
  } else {
    fail(`these modes delegate wording to _writing.md but never read it: ${missingRead.join(', ')} (#2006)`);
  }

  // The delegation must not have taken the mode-specific contracts with it:
  // those are set locally and _writing.md says nothing about them.
  const coverSrc = readFile('modes/cover.md');
  const emailSrc = readFile('modes/email.md');
  const contractsIntact =
    /350-420 words/.test(coverSrc) &&
    /Bullet format/.test(coverSrc) &&
    /Self-check/.test(coverSrc) &&
    /Tone consistency/.test(coverSrc) &&
    /Attachment checklist/i.test(emailSrc) &&
    /Do not write files unless the user explicitly asks/.test(emailSrc);
  if (contractsIntact) {
    pass('cover/email output contracts survived the _writing.md delegation (#2006)');
  } else {
    fail('a cover/email output contract (word count, bullet format, self-check, tone, attachments, draft-only) went missing (#2006)');
  }
}

// --- _custom.md must be READ, not just written (#1388): Sources of Truth row +
// honor rule in _shared.md, and an explicit pre-generation read in pdf.md ---
const pdfModeCustom = readFile('modes/pdf.md');
const markersAppearInOrder = (text, markers) => {
  let cursor = -1;
  for (const marker of markers) {
    const idx = text.indexOf(marker, cursor + 1);
    if (idx === -1 || idx <= cursor) return false;
    cursor = idx;
  }
  return true;
};
if (
  shared.includes('| _custom.md | `modes/_custom.md` (if exists) |') &&
  markersAppearInOrder(shared, [
    'Read _profile.md AFTER this file',
    'Read _custom.md (if it exists) AFTER _profile.md',
    'honor its house rules in every mode',
  ]) &&
  shared.includes('does not expire between sessions or between items in a batch') &&
  pdfModeCustom.includes('read `modes/_custom.md` (if it exists) and apply its formatting/content house rules')
) {
  pass('_custom.md is wired into the read path: Sources of Truth row + honor rule in _shared.md + explicit read in pdf.md (#1388)');
} else {
  fail('_custom.md read-path regressed: missing Sources of Truth row, honor rule in _shared.md, or the pre-generation read in pdf.md (#1388 would reopen)');
}

const emailMode = readFile('modes/email.md');
if (
  emailMode.includes('Application Email Drafts') &&
  emailMode.includes('Never submit') &&
  emailMode.includes('Never send email') &&
  emailMode.includes('Never click send') &&
  emailMode.includes('hr_application') &&
  emailMode.includes('referral_request') &&
  emailMode.includes('cold_application') &&
  emailMode.includes('Attachment checklist') &&
  emailMode.includes('candidate.wechat') &&
  emailMode.includes('data/pdf-index.tsv') &&
  emailMode.includes('voice-dna.md') &&
  emailMode.includes('cv.md') &&
  emailMode.includes('article-digest.md') &&
  emailMode.includes('config/profile.yml') &&
  emailMode.includes('modes/_profile.md')
) {
  pass('email mode covers formal drafts, no-send safety, variants, attachments, contact fields, and source boundaries');
} else {
  fail('email mode missing required application-email behavior');
}

const applyMode = readFile('modes/apply.md');
if (
  applyMode.includes('## Step 5 — Preflight gate') &&
  applyMode.includes('verify liveness with Playwright') &&
  applyMode.includes('matching report has been loaded') &&
  applyMode.includes('Do not continue to Step 6 until this preflight is resolved') &&
  applyMode.includes('refuse to generate final copy')
) {
  pass('apply mode includes liveness and role-match preflight gate');
} else {
  fail('apply mode missing liveness/role-match preflight gate');
}

if (
  applyMode.includes('## Application Answers') &&
  applyMode.includes('**State:** filled') &&
  applyMode.includes('**State:** submitted') &&
  applyMode.includes('Do not rename, reorder, or edit the existing A-H report blocks') &&
  applyMode.includes('src/applications/answers.ts')
) {
  pass('apply mode persists filled/submitted answers in an additive report section');
} else {
  fail('apply mode missing additive Application Answers persistence instructions');
}

const expandMode = readFile('modes/expand.md');
if (
  /never fetch unlinked URLs/i.test(expandMode) &&
  /halt until explicit approval is given/i.test(expandMode) &&
  /node src\/applications\/add-entry\.mjs/i.test(expandMode) &&
  /--stdin/i.test(expandMode) &&
  /Additive Only/i.test(expandMode) &&
  /Treat fetched evidence text as literal/i.test(expandMode)
) {
  pass('expand mode includes url limits, confirm gate, add-entry funneling, additive-only, and literal evidence rules');
} else {
  fail('expand mode missing required behavior boundaries (url limits, confirm gate, additive-only, literal evidence, add-entry funneling)');
}

try {
  const {
    formatApplicationAnswersSection,
    upsertApplicationAnswersSection,
  } = await import(pathToFileURL(join(ROOT, 'src/applications/answers.ts')).href);

  const snapshot = {
    date: '2026-06-30',
    state: 'submitted',
    freeText: [
      { question: 'Why this role?', answer: 'I want to apply production AI agent experience here.' },
    ],
    selections: [
      { field: 'Technical areas', selected: ['Node.js', 'Go', 'LLM evaluation'] },
    ],
    fieldValues: [
      { field: 'Compensation expectation', value: '$150k base' },
    ],
    files: [
      { field: 'CV', path: 'output/acme-cv.pdf', version: 'v3' },
      { field: 'Cover letter', path: 'output/acme-cover-letter.pdf' },
    ],
  };

  const section = formatApplicationAnswersSection(snapshot);
  if (
    section.includes('## Application Answers') &&
    section.includes('**Date:** 2026-06-30') &&
    section.includes('**State:** submitted') &&
    section.includes('Why this role?') &&
    section.includes('Node.js, Go, LLM evaluation') &&
    section.includes('Compensation expectation') &&
    section.includes('output/acme-cv.pdf (v3)')
  ) {
    pass('application answers formatter captures free text, selections, field values, files, date, and state');
  } else {
    fail(`application answers formatter dropped expected data:\n${section}`);
  }

  const report = [
    '# Evaluation: Acme - Staff Engineer',
    '',
    '## G) Posting Legitimacy',
    'original G content',
    '',
    '## H) Draft Application Answers',
    'draft H content',
    '',
    '## Keywords extracted',
    'agentic systems, node, go',
    '',
  ].join('\n');
  const updated = upsertApplicationAnswersSection(report, snapshot);
  const existingBlocksPreserved =
    updated.includes('## G) Posting Legitimacy\noriginal G content') &&
    updated.includes('## H) Draft Application Answers\ndraft H content') &&
    updated.includes('## Keywords extracted\nagentic systems, node, go');
  const existingOrderPreserved =
    updated.indexOf('## G) Posting Legitimacy') < updated.indexOf('## H) Draft Application Answers') &&
    updated.indexOf('## H) Draft Application Answers') < updated.indexOf('## Keywords extracted') &&
    updated.indexOf('## Keywords extracted') < updated.indexOf('## Application Answers');
  if (existingBlocksPreserved && existingOrderPreserved) {
    pass('application answers upsert appends without changing existing report blocks');
  } else {
    fail(`application answers upsert disturbed report blocks:\n${updated}`);
  }

  const refreshed = upsertApplicationAnswersSection([
    report.trimEnd(),
    '',
    '## Application Answers',
    '',
    'old filled snapshot',
    '',
    '## Later Additive Section',
    'later content',
    '',
  ].join('\n'), snapshot);
  const applicationAnswerHeadings = refreshed.match(/^## Application Answers$/gm) || [];
  if (
    applicationAnswerHeadings.length === 1 &&
    !refreshed.includes('old filled snapshot') &&
    refreshed.includes('## Later Additive Section\nlater content') &&
    refreshed.indexOf('## Application Answers') < refreshed.indexOf('## Later Additive Section')
  ) {
    pass('application answers upsert refreshes only the existing Application Answers section');
  } else {
    fail(`application answers upsert did not replace only its own section:\n${refreshed}`);
  }
} catch (e) {
  fail(`application answers helper crashed: ${e.message}`);
}

if (
  run(NODE, ['src/applications/answers.ts', '--report', '--input'], { stdio: ['pipe', 'pipe', 'pipe'] }) === null &&
  run(NODE, ['src/applications/answers.ts', '--report', '--input', 'answers.json'], { stdio: ['pipe', 'pipe', 'pipe'] }) === null
) {
  pass('application-answers CLI rejects missing option values');
} else {
  fail('application-answers CLI accepted a missing option value');
}

const ofertaMode = readFile('modes/oferta.md');
const autoPipelineMode = readFile('modes/auto-pipeline.md');
if (
  ofertaMode.includes('## Liveness gate (URL inputs)') &&
  ofertaMode.includes('closed posting evidence') &&
  ofertaMode.includes('Do not continue to Block A until this gate is resolved') &&
  autoPipelineMode.includes('## Step 0.5 — Liveness gate') &&
  autoPipelineMode.includes('closed posting evidence') &&
  autoPipelineMode.includes('Do not continue to Step 1 until this gate is resolved')
) {
  pass('eval modes (oferta/auto-pipeline) gate dead links before evaluation');
} else {
  fail('eval modes missing liveness gate before evaluation');
}

if (
  ofertaMode.includes('## Bounded Research Budget') &&
  ofertaMode.includes('single-pass') &&
  ofertaMode.includes('hard cap: 5 total WebSearch queries') &&
  ofertaMode.includes('Do not invoke `deep-research`') &&
  ofertaMode.includes('Do not spawn subagents') &&
  ofertaMode.includes('Do not continue researching after the query cap is reached') &&
  autoPipelineMode.includes('bounded research budget') &&
  autoPipelineMode.includes('must not invoke `deep-research`') &&
  autoPipelineMode.includes('must not spawn subagents')
) {
  pass('eval modes bound company/comp research to a non-recursive query budget (#1235)');
} else {
  fail('eval modes do not bound company/comp research against recursive fanout (#1235)');
}

if (
  ofertaMode.includes('### Geo-mismatch check') &&
  ofertaMode.includes('binding attendance requirement') &&
  ofertaMode.includes('⚠️ **Geo-mismatch:** location field says remote, but JD body says') &&
  ofertaMode.includes('silence is absence of signal, not agreement')
) {
  pass('oferta cross-checks the remote location field against JD-body signals (#1433)');
} else {
  fail('oferta missing geo-mismatch cross-check of location field vs JD body (#1433)');
}

if (
  ofertaMode.includes('### Work-authorization check') &&
  ofertaMode.includes('⛔ **No sponsorship:** JD states "{verbatim JD line}" and role is outside your authorized_in') &&
  ofertaMode.includes('**Work Auth:**') &&
  ofertaMode.includes('this tier is **NEUTRAL**')
) {
  pass('oferta cross-checks visa sponsorship against candidate work authorization');
} else {
  fail('oferta missing work-authorization / visa-sponsorship signal in Block A');
}

// --- Block G agency licensing check (#2037) ---
{
  // 1. Jurisdiction table exists, parses as YAML, and the CA-ON seed is complete
  const alPath = join(ROOT, 'templates', 'agency-licensing.yml');
  if (!existsSync(alPath)) {
    fail('templates/agency-licensing.yml missing (#2037)');
  } else {
    try {
      const { load } = await import('js-yaml');
      const alRaw = readFileSync(alPath, 'utf-8');
      const al = load(alRaw);
      const on = al?.jurisdictions?.['CA-ON'];
      if (
        on &&
        on.licensing_required_for === 'both' &&
        String(on.effective) === '2024-07-01' &&
        typeof on.registry?.url === 'string' && on.registry.url.includes('ontario.ca') &&
        typeof on.registry?.what_it_shows === 'string' && on.registry.what_it_shows.length > 0 &&
        typeof on.legal_basis === 'string' && on.legal_basis.includes('O. Reg. 99/23') &&
        typeof on.client_side_prohibition === 'string' && on.client_side_prohibition.length > 0 &&
        typeof on.penalties === 'string' && on.penalties.length > 0 &&
        typeof on.transitional_notes === 'string' && on.transitional_notes.length > 0 &&
        Array.isArray(on.sources) && on.sources.length > 0 &&
        Boolean(on.as_of)
      ) {
        pass('agency-licensing.yml parses and CA-ON seed carries both-scope licensing, corrected 2024-07-01 effective date, ontario.ca registry, legal basis, client-side prohibition, penalties, transitional notes, sources, as_of (#2037)');
      } else {
        fail('agency-licensing.yml CA-ON seed incomplete — needs licensing_required_for both, effective 2024-07-01 (O. Reg. 339/23 delayed commencement — NOT 2024-01-01), registry.url on ontario.ca with what_it_shows, legal_basis (O. Reg. 99/23), client_side_prohibition, penalties, transitional_notes, sources, as_of (#2037)');
      }
      if (
        alRaw.includes('CONTRIBUTION RULE') &&
        alRaw.includes('NEVER-ASSERT RULE') &&
        alRaw.includes('never a third-party mirror')
      ) {
        pass('agency-licensing.yml header documents the contribution rule, the never-assert rule, and the official-registry-only requirement (#2037)');
      } else {
        fail('agency-licensing.yml header missing the contribution rule, never-assert rule, and/or official-registry-only requirement (#2037)');
      }
    } catch (e) {
      fail(`templates/agency-licensing.yml does not parse as YAML: ${e.message} (#2037)`);
    }
  }

  // 2. oferta.md carries the agency-licensing section with the agency-mediated
  //    trigger, registry pointer, tracker-note suggestion, and jurisdiction derivation
  const alStart = ofertaMode.indexOf('Agency Licensing Check');
  const alEnd = ofertaMode.indexOf('### Output format:', Math.max(alStart, 0));
  const alSection = alStart >= 0 && alEnd > alStart ? ofertaMode.slice(alStart, alEnd) : '';
  if (
    alSection.includes('templates/agency-licensing.yml') &&
    alSection.includes('agency-mediated') &&
    alSection.includes('"our client"') &&
    alSection.includes('{registry.url}') &&
    alSection.includes('via={Agency}') &&
    alSection.includes('never writes the tracker itself') &&
    alSection.includes('config/profile.yml') &&
    alSection.includes('skip this signal silently') &&
    alSection.includes('not legal advice')
  ) {
    pass('oferta Block G agency-licensing signal pins the agency-mediated trigger, registry pointer, via={Agency} tracker-note suggestion, jurisdiction derivation, silent skip, not-legal-advice note (#2037)');
  } else {
    fail('oferta Block G missing/incomplete agency-licensing section — needs table reference, agency-mediated trigger ("our client"), registry pointer, via={Agency} tracker-note suggestion (mode never writes the tracker), config/profile.yml jurisdiction derivation, silent skip for no-row jurisdictions, not-legal-advice note (#2037)');
  }

  // 3. Hard-rule pins: the signal never asserts unlicensed status and never
  //    fetches/scrapes the registry (zero-fetch pillar)
  if (
    alSection.includes('never asserts an agency is unlicensed') &&
    alSection.includes('never fetches or scrapes the registry')
  ) {
    pass('oferta agency-licensing signal pins the never-assert-unlicensed and never-fetch/scrape-registry hard rules (#2037)');
  } else {
    fail('oferta agency-licensing signal missing the hard rules — must state it "never asserts an agency is unlicensed" and "never fetches or scrapes the registry" (#2037)');
  }

  // 4. Phrasing discipline holds in the report-facing text: the blockquote
  //    templates the agent renders describe the regime and hand over the
  //    registry link — never accusations about a specific agency. Clause-
  //    directed regex (per #2029/#2031): ban "this/the agency is unlicensed /
  //    operating illegally" patterns while letting regime descriptions
  //    ("Ontario has required ... licences since 2024-07-01") pass.
  const alQuoteLines = alSection.split('\n').filter((l) => l.trimStart().startsWith('>'));
  const alAccusatory = alQuoteLines.filter((l) =>
    /(this|the|that|an?y?)\s+(agency|recruiter|operator)\s+(is|was|are|were)\s+(unlicensed|not\s+licensed|operating\s+(illegally|unlawfully)|breaking\s+the\s+law)/i.test(l)
  );
  if (alSection && alQuoteLines.length >= 1 && alAccusatory.length === 0) {
    pass('agency-licensing report template states regime facts + registry pointer only — no "agency is unlicensed/operating illegally" assertions (#2037)');
  } else {
    fail(`agency-licensing phrasing discipline broken: ${alAccusatory.length ? `accusatory blockquote line(s): ${alAccusatory[0].trim().slice(0, 80)}` : 'expected a blockquote output template in the section'} (#2037)`);
  }
}

// --- Block G AI-screening disclosure signal (#2892, jurisdiction-compliance-lens umbrella #2026) ---
{
  // 1. Jurisdiction table exists, parses as YAML, and all three verified
  //    seeds (US-NY-NYC, US-IL, EU) are complete per the header schema.
  const asdPath = join(ROOT, 'templates', 'jurisdiction-ai-screening-disclosure.yml');
  if (!existsSync(asdPath)) {
    fail('templates/jurisdiction-ai-screening-disclosure.yml missing (#2892)');
  } else {
    try {
      const asdRaw = readFileSync(asdPath, 'utf-8');
      const asd = yaml.load(asdRaw);
      const j = asd?.jurisdictions || {};
      const rowComplete = (row) =>
        row &&
        typeof row.jurisdiction_name === 'string' && row.jurisdiction_name.length > 0 &&
        typeof row.law_name === 'string' && row.law_name.length > 0 &&
        typeof row.effective === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.effective) &&
        typeof row.requires === 'string' && row.requires.length > 0 &&
        Array.isArray(row.disclosure_language_examples) && row.disclosure_language_examples.length > 0 &&
        typeof row.official_source?.url === 'string' && row.official_source.url.length > 0 &&
        typeof row.legal_basis === 'string' && row.legal_basis.length > 0 &&
        Array.isArray(row.sources) && row.sources.length > 0 &&
        Boolean(row.as_of);

      // CodeRabbit finding 1 (#2896): a state-wide US-NY key is wrong — Local
      // Law 144 splits into a job-location-keyed audit duty and a candidate-
      // residency-keyed (five boroughs) notice duty. The row must be keyed
      // city-specifically and carry BOTH condition fields explicitly, so a
      // generic "New York, USA" profile can never be mistaken for a match.
      const nyRow = j['US-NY-NYC'];
      const nyRowCityKeyed =
        !j['US-NY'] && // the old state-wide key must be gone, not just supplemented
        rowComplete(nyRow) &&
        String(nyRow.effective) === '2023-07-05' &&
        nyRow.law_name.includes('Local Law 144') &&
        typeof nyRow.job_location_condition === 'string' && nyRow.job_location_condition.length > 0 &&
        typeof nyRow.candidate_residency_condition === 'string' &&
        /five boroughs|Manhattan/i.test(nyRow.candidate_residency_condition) &&
        /New York State|not\s+NYC|not\s+sufficient/i.test(nyRow.candidate_residency_condition);

      // CodeRabbit finding 2 (#2896): the EU AI Act's high-risk obligations
      // for stand-alone Annex III systems were provisionally deferred (May
      // 2026 Digital Omnibus agreement) from 2026-08-02 to 2027-12-02, and
      // official_source.url must point at an actual EU institutional source
      // (EUR-Lex or a *.europa.eu page) — not a third-party summary site.
      const euRow = j['EU'];
      const euRowCorrected =
        rowComplete(euRow) &&
        String(euRow.effective) === '2027-12-02' &&
        euRow.law_name.includes('2024/1689') &&
        /europa\.eu/i.test(euRow.official_source.url) &&
        /Digital Omnibus/i.test(euRow.enforcement_notes || '') &&
        /2026-08-02/.test(euRow.enforcement_notes || '') &&
        /provisional/i.test(euRow.enforcement_notes || '');

      if (
        nyRowCityKeyed &&
        rowComplete(j['US-IL']) && j['US-IL'].law_name.includes('820 ILCS 42') &&
        euRowCorrected
      ) {
        pass('jurisdiction-ai-screening-disclosure.yml parses and all three seeds carry corrected facts: US-NY-NYC (Local Law 144, city-keyed with explicit job_location_condition + candidate_residency_condition, no leftover state-wide US-NY key), US-IL (820 ILCS 42), EU AI Act 2024/1689 (effective 2027-12-02 per the provisional Digital Omnibus deferral, official_source on a europa.eu domain) (#2896 CodeRabbit findings 1+2)');
      } else {
        fail('jurisdiction-ai-screening-disclosure.yml seeds incomplete/incorrect — needs US-NY-NYC (not state-wide US-NY) with job_location_condition + candidate_residency_condition (five-boroughs, explicitly excluding a generic New York State match), US-IL (820 ILCS 42), and EU (AI Act 2024/1689, effective 2027-12-02, official_source.url on a europa.eu domain, enforcement_notes documenting the provisional Digital Omnibus deferral from the original 2026-08-02 date) (#2896)');
      }

      if (
        asdRaw.includes('CONTRIBUTION RULE') &&
        asdRaw.includes('NEVER-ASSERT RULE') &&
        asdRaw.includes('never a third-party mirror')
      ) {
        pass('jurisdiction-ai-screening-disclosure.yml header documents the contribution rule, the never-assert rule, and the official-source-only requirement (#2892)');
      } else {
        fail('jurisdiction-ai-screening-disclosure.yml header missing the contribution rule, never-assert rule, and/or official-source-only requirement (#2892)');
      }
    } catch (e) {
      fail(`templates/jurisdiction-ai-screening-disclosure.yml does not parse as YAML: ${e.message} (#2892)`);
    }
  }

  // 2. oferta.md carries Signal 15 with both the presence-based (a) and
  //    corroborating-only (b) halves, the jurisdiction derivation mirroring
  //    the agency-licensing/immigration-status pattern, and the not-legal-advice note.
  const asdStart = ofertaMode.indexOf('**15. AI-Screening Disclosure**');
  const asdEnd = ofertaMode.indexOf('### Output format:', Math.max(asdStart, 0));
  const asdSection = asdStart >= 0 && asdEnd > asdStart ? ofertaMode.slice(asdStart, asdEnd) : '';
  if (
    asdSection &&
    asdSection.includes('templates/jurisdiction-ai-screening-disclosure.yml') &&
    asdSection.includes('config/profile.yml') &&
    asdSection.includes('fires standalone') &&
    asdSection.includes('corroborating-only') &&
    asdSection.includes('never fires standalone') &&
    asdSection.includes('No table row for the candidate') &&
    asdSection.includes('not legal advice')
  ) {
    pass('oferta Block G Signal 15 pins the jurisdiction table reference, config/profile.yml jurisdiction derivation, presence-based standalone trigger, corroborating-only absence trigger, silent skip for no-row jurisdictions, not-legal-advice note (#2892)');
  } else {
    fail('oferta Block G missing/incomplete AI-screening disclosure section — needs table reference, config/profile.yml jurisdiction derivation, presence-based (a) firing standalone, absence-based (b) as corroborating-only (never standalone), silent skip for no-row jurisdictions, not-legal-advice note (#2892)');
  }

  // 2b. CodeRabbit finding 1 (#2896): a candidate profile that just says
  //     "New York, USA" (state-level, no city) must NOT be treated as a
  //     match for the NYC candidate-residency condition — the rule text
  //     must say so explicitly, not leave it to inference.
  if (
    asdSection.includes('US-NY-NYC') &&
    asdSection.includes('New York, USA" or "New York State" location string is NOT sufficient') &&
    asdSection.includes('Buffalo or Albany') &&
    asdSection.includes('candidate_residency_condition') &&
    asdSection.includes('job_location_condition')
  ) {
    pass('oferta Block G Signal 15 explicitly rejects a state-wide "New York, USA"/"New York State" profile location as a match for the NYC candidate-residency condition, and distinguishes job_location_condition (not evaluated by this signal) from candidate_residency_condition (the only half this signal can check) (#2896 CodeRabbit finding 1)');
  } else {
    fail('oferta Block G Signal 15 must explicitly state that a generic "New York, USA"/"New York State" profile location does NOT satisfy the US-NY-NYC candidate-residency condition (Buffalo/Albany counter-example), and must distinguish job_location_condition from candidate_residency_condition (#2896 CodeRabbit finding 1)');
  }

  // 3. Hard rule: never fetches or scrapes official_source.url (zero-fetch pillar)
  if (asdSection.includes('never fetches or scrapes anything')) {
    pass('oferta AI-screening disclosure signal pins the never-fetch/scrape hard rule (#2892)');
  } else {
    fail('oferta AI-screening disclosure signal missing the never-fetch/scrape hard rule (#2892)');
  }

  // 4. Phrasing discipline holds in the report-facing text: the blockquote
  //    templates describe the statutory fact + posting silence — never an
  //    accusation that the employer skipped a required disclosure.
  const asdQuoteLines = asdSection.split('\n').filter((l) => l.trimStart().startsWith('>'));
  const asdAccusatory = asdQuoteLines.filter((l) =>
    /(this|the)\s+employer\s+(is|was|are|were|failed|did\s+not)\s+(breaking|violating|skipped|non-compliant)/i.test(l)
  );
  if (asdSection && asdQuoteLines.length >= 2 && asdAccusatory.length === 0) {
    pass('AI-screening disclosure report templates state statutory fact + posting silence only — no "employer failed/violated/non-compliant" assertions (#2892)');
  } else {
    fail(`AI-screening disclosure phrasing discipline broken: ${asdAccusatory.length ? `accusatory blockquote line(s): ${asdAccusatory[0].trim().slice(0, 80)}` : 'expected 2+ blockquote output templates (presence + corroborating-only) in the section'} (#2892)`);
  }

  // 5. Deferred follow-up (#2676 cross-reference, #1404/#1405 analytics layer)
  //    is explicitly noted as out of scope, not silently absorbed.
  if (asdSection.includes('#2676') && asdSection.includes('#1404/#1405')) {
    pass('oferta AI-screening disclosure signal explicitly defers the #2676 cross-reference and #1404/#1405 analytics-layer follow-up (#2892)');
  } else {
    fail('oferta AI-screening disclosure signal should explicitly note the #2676 cross-reference and #1404/#1405 analytics-layer follow-up as deferred, not attempted here (#2892)');
  }

  // 6. Risk Summary row exists and follows the "activates automatically" pattern
  const riskSummarySection = ofertaMode.slice(
    ofertaMode.indexOf('## Risk Summary (after Block G)'),
    ofertaMode.indexOf('Block format:')
  );
  if (
    riskSummarySection.includes('AI-screening disclosure') &&
    riskSummarySection.includes('activates automatically once the check exists')
  ) {
    pass('oferta Risk Summary table carries the AI-screening disclosure row, activating automatically once the check exists (#2892)');
  } else {
    fail('oferta Risk Summary table missing the AI-screening disclosure row (or missing the "activates automatically" phrasing) (#2892)');
  }

  // 7. docs/ARCHITECTURE.md#template-architecture-and-contracts documents the new table
  const templatesReadme = readFile('docs/ARCHITECTURE.md');
  if (templatesReadme.includes('jurisdiction-ai-screening-disclosure.yml')) {
    pass('docs/ARCHITECTURE.md#template-architecture-and-contracts documents jurisdiction-ai-screening-disclosure.yml (#2892)');
  } else {
    fail('docs/ARCHITECTURE.md#template-architecture-and-contracts missing an entry for jurisdiction-ai-screening-disclosure.yml (#2892)');
  }

  // 8. batch/batch-prompt.md Machine Summary schema carries the new
  //    ai_screening_disclosure risk_summary key (source of truth for downstream parsers)
  const batchPrompt = readFile('batch/batch-prompt.md');
  if (batchPrompt.includes('ai_screening_disclosure:')) {
    pass('batch/batch-prompt.md Machine Summary schema includes the ai_screening_disclosure risk_summary key (#2892)');
  } else {
    fail('batch/batch-prompt.md Machine Summary schema missing the ai_screening_disclosure risk_summary key (#2892)');
  }

  // 9. check-table-freshness.ts discovers the new table automatically —
  //    schema-agnostic discovery, no per-table registration required (#2036).
  //    CodeRabbit finding 3 (#2896): don't assert an exact row count (this
  //    table explicitly invites community-contributed rows, per its own
  //    header) — assert the three seed keys are present and every discovered
  //    row carries as_of, so a legitimate 4th+ row never breaks this test,
  //    but a missing seed or a row without as_of still fails it.
  try {
    const freshnessMod = await import(pathToFileURL(join(ROOT, 'scripts/validation/check-table-freshness.ts')).href);
    const asdDoc = yaml.load(asdPath && existsSync(asdPath) ? readFileSync(asdPath, 'utf-8') : '');
    const rows = freshnessMod.extractRows(asdDoc || {});
    const discoveredKeys = new Set(rows.map((r) => r.row?.jurisdiction));
    const seedKeys = ['US-NY-NYC', 'US-IL', 'EU'];
    const allSeedsDiscovered = seedKeys.every((k) => discoveredKeys.has(k));
    const allRowsHaveAsOf = rows.length > 0 && rows.every((r) => !r.missingAsOf);
    if (allSeedsDiscovered && allRowsHaveAsOf) {
      pass(`check-table-freshness.ts extractRows() auto-discovers all 3 seed rows (US-NY-NYC, US-IL, EU) of jurisdiction-ai-screening-disclosure.yml with as_of present, tolerating future community-contributed rows (${rows.length} rows discovered) — no registration step needed (#2036, #2896 CodeRabbit finding 3)`);
    } else {
      fail(`check-table-freshness.ts extractRows() did not cleanly discover the seed rows of jurisdiction-ai-screening-disclosure.yml — discovered keys: ${[...discoveredKeys].join(', ') || '(none)'}, missing seeds: ${seedKeys.filter((k) => !discoveredKeys.has(k)).join(', ') || 'none'}, any missing as_of: ${!allRowsHaveAsOf} (#2896)`);
    }
  } catch (e) {
    fail(`could not import check-table-freshness.ts to verify auto-discovery: ${e.message} (#2892)`);
  }
}

// --- Block G pay-transparency range-width signal (#2019, re-scoped #2280) ---
{
  // Maintainer direction (#2280): the jurisdiction table is gone — no
  // external YAML, no legal threshold. Only the self-computed range-width
  // heuristic (former 13a) survives; the corroborating missing-range
  // sub-signal (former 13b) had no trigger without the table and was removed
  // with it.
  const ptPath = join(ROOT, 'templates', 'pay-transparency.yml');
  if (existsSync(ptPath)) {
    fail('templates/pay-transparency.yml should have been removed per maintainer direction (#2280)');
  } else {
    pass('templates/pay-transparency.yml removed — no jurisdiction table remains (#2280)');
  }

  // oferta.md carries the standalone, table-free range-width signal
  const ptStart = ofertaMode.indexOf('Pay-Transparency Range-Width Check');
  const ptEnd = ofertaMode.indexOf('### Output format:', Math.max(ptStart, 0));
  const ptSection = ptStart >= 0 && ptEnd > ptStart ? ofertaMode.slice(ptStart, ptEnd) : '';
  if (
    ptSection &&
    !ptSection.includes('templates/pay-transparency.yml') &&
    !/13b/.test(ptSection) &&
    ptSection.includes('general heuristic') &&
    ptSection.includes('top - bottom > 0.5 × bottom') &&
    ptSection.includes('Phrasing discipline (mandatory)') &&
    ptSection.includes('not legal advice')
  ) {
    pass('oferta Block G has the table-free, self-computed pay-transparency range-width signal (#2280)');
  } else {
    fail('oferta Block G missing/incomplete pay-transparency range-width section — needs table-free arithmetic heuristic, "general heuristic" framing, the documented threshold formula (top - bottom > 0.5 × bottom), phrasing discipline, not-legal-advice note, and no leftover table/13b references (#2280)');
  }

  // Phrasing discipline holds in the report-facing text: the blockquote
  // template the agent renders must state facts, never legal accusations.
  // (The rule text itself may quote the banned phrases to forbid them,
  // so only '>' lines — the rendered output templates — are scanned.)
  const ptQuoteLines = ptSection.split('\n').filter((l) => l.trimStart().startsWith('>'));
  const accusatory = ptQuoteLines.filter((l) => /illegal|violation|breaking the law/i.test(l));
  if (ptSection && ptQuoteLines.length >= 1 && accusatory.length === 0) {
    pass('pay-transparency report template states facts only — no "illegal"/"violation"/"breaking the law" assertions (#2280)');
  } else {
    fail(`pay-transparency phrasing discipline broken: ${accusatory.length ? `accusatory blockquote line(s): ${accusatory[0].trim().slice(0, 80)}` : 'expected 1+ blockquote output template in the section'} (#2280)`);
  }
}

// --- Block G minimum-wage lawyer question (#2025, reshaped #2280) ---
// Per maintainer direction on #2027: no jurisdiction wage table, no
// comparison/assertion against any statutory rate. This signal only does
// the arithmetic that needs no legal table (offer -> comparable hourly
// figure) and routes the actual compliance question to a lawyer.
{
  // 1. templates/minimum-wage.yml must be GONE — the reshape's whole point
  //    is that no rate table should exist to go stale.
  const mwPath = join(ROOT, 'templates', 'minimum-wage.yml');
  if (!existsSync(mwPath)) {
    pass('templates/minimum-wage.yml removed — no jurisdiction wage table ships (#2280)');
  } else {
    fail('templates/minimum-wage.yml still exists — maintainer direction on #2027/#2280 was to drop the rate table entirely');
  }

  // 2. oferta.md carries the reshaped section: no reference to the deleted
  //    table, jurisdiction still resolved strictly from the JD (no
  //    config/profile.yml fallback), the fixed-cash comparable-amount gate
  //    and JD-hours-first normalization are preserved, and no staleness/
  //    carve-out-eligibility machinery (which existed only to support the
  //    now-deleted table comparison) remains.
  const mwStart = ofertaMode.indexOf('**14. Minimum-Wage Lawyer Question**');
  const mwEnd = ofertaMode.indexOf('### Output format:', Math.max(mwStart, 0));
  const mwSection = mwStart >= 0 && mwEnd > mwStart ? ofertaMode.slice(mwStart, mwEnd) : '';
  if (
    mwSection &&
    !mwSection.includes('templates/minimum-wage.yml') &&
    mwSection.includes('NEVER from `config/profile.yml`') &&
    mwSection.includes('Comparable-amount gate (mandatory)') &&
    mwSection.includes('guaranteed, fixed cash amount') &&
    mwSection.includes('bonuses, commissions, allowances, overtime pay, 13th-month') &&
    mwSection.includes("JD's own stated working hours") &&
    mwSection.includes('2080 hours/year') &&
    mwSection.includes('always disclose in the output which hours figure was used') &&
    mwSection.includes('Jurisdiction resolution (mandatory)') &&
    mwSection.includes('[ask your lawyer]') &&
    mwSection.includes('never conditioned on whether') &&
    !mwSection.includes('staleness gate') &&
    !mwSection.includes('Carve-out honesty') &&
    !mwSection.includes('as_of') &&
    !mwSection.includes('reference rate')
  ) {
    pass('oferta Block G signal 13 dropped the wage-table reference and staleness/carve-out-eligibility machinery while keeping jurisdiction-strict resolution (no profile fallback), the fixed-cash comparable-amount gate, and JD-hours-first normalization (#2280)');
  } else {
    fail('oferta Block G signal 13 missing/incomplete post-#2280 reshape — needs: no templates/minimum-wage.yml reference, jurisdiction still resolved strictly from the JD only, fixed-cash comparable-amount gate excluding ranges/variable comp, JD-hours-first normalization with 2080 fallback disclosure, [ask your lawyer] routing, unconditional firing rule, AND removal of the old staleness gate / carve-out-honesty / as_of / reference-rate language that only made sense with a table (#2280)');
  }

  // 3. Phrasing discipline: the rendered blockquote must never assert or
  //    imply a current statutory minimum wage, never claim compliance either
  //    way, and must route to [ask your lawyer]. (The rule text itself may
  //    quote banned phrases to forbid them, so only '>' lines — the
  //    rendered output template — are scanned.)
  const mwQuoteLines = mwSection.split('\n').filter((l) => l.trimStart().startsWith('>'));
  const mwAccusatory = mwQuoteLines.filter((l) => /illegal|violation|breaking the law/i.test(l));
  const mwHasLawyerRouting = mwQuoteLines.some((l) => l.includes('[ask your lawyer]'));
  if (mwSection && mwQuoteLines.length >= 1 && mwAccusatory.length === 0 && mwHasLawyerRouting) {
    pass('minimum-wage report template routes to [ask your lawyer] with no "illegal"/"violation"/"breaking the law" assertions (#2280)');
  } else {
    fail(`minimum-wage phrasing discipline broken: ${mwAccusatory.length ? `accusatory blockquote line(s): ${mwAccusatory[0].trim().slice(0, 80)}` : (!mwHasLawyerRouting ? 'missing [ask your lawyer] routing in rendered blockquote' : 'expected a blockquote output template in the section')} (#2280)`);
  }

  // 4. The rendered lawyer question must follow the agreed exact shape from
  //    his #2027 comment: computed hourly figure, hours basis disclosed,
  //    jurisdiction name, statutory-minimum question, AND a mention of
  //    special rates (student/homeworker) as a prompt — never an assertion
  //    of eligibility, since there is no table to judge that from anymore.
  const mwHandoffQuote = mwQuoteLines.find((l) => l.includes('[ask your lawyer]')) || '';
  if (
    /\/hour/i.test(mwHandoffQuote) &&
    /statutory minimum/i.test(mwHandoffQuote) &&
    /jurisdiction_name|\{jurisdiction/i.test(mwHandoffQuote) &&
    /student/i.test(mwHandoffQuote) &&
    /homeworker/i.test(mwHandoffQuote)
  ) {
    pass('minimum-wage lawyer question follows the maintainer-specified shape: computed hourly figure, jurisdiction placeholder, statutory-minimum question, special-rates (student/homeworker) prompt (#2280)');
  } else {
    fail('minimum-wage lawyer question does not match the maintainer-specified shape — must include the hourly figure, the jurisdiction placeholder, the statutory-minimum question, and a student/homeworker special-rates prompt (#2280)');
  }

  // 5. Behavioral test for the hourly-conversion arithmetic itself (the part
  //    of the old algorithm that survives the reshape unchanged): fixed
  //    cash amount -> comparable hourly figure, JD-stated hours preferred,
  //    2080-hour fallback only when the JD is silent, ranges/variable comp
  //    excluded by the comparable-amount gate.
  {
    function computeHourlyFigure({ advertisedComp, isRange, isVariable, period, jdStatedHoursPerYear }) {
      if (advertisedComp == null || isRange || isVariable) return { skip: true };
      if (period === 'hourly') {
        return { skip: false, hourly: advertisedComp, hoursBasis: 'n/a (already hourly)' };
      }
      let annual = period === 'monthly' ? advertisedComp * 12 : advertisedComp;
      const hoursPerYear = jdStatedHoursPerYear ?? 2080;
      const hoursBasis = jdStatedHoursPerYear ? 'JD-stated' : '2080-hour fallback';
      if (!hoursPerYear) return { skip: true };
      return { skip: false, hourly: annual / hoursPerYear, hoursBasis };
    }

    // (a) already hourly -> passthrough
    const hourly = computeHourlyFigure({ advertisedComp: 22.50, isRange: false, isVariable: false, period: 'hourly' });
    // (b) annual, JD states 37.5 hrs/week * 52 = 1950 hrs/year -> preferred over 2080
    const annualJdHours = computeHourlyFigure({ advertisedComp: 62400, isRange: false, isVariable: false, period: 'annual', jdStatedHoursPerYear: 1950 });
    // (c) annual, JD silent on hours -> 2080 fallback
    const annualFallback = computeHourlyFigure({ advertisedComp: 62400, isRange: false, isVariable: false, period: 'annual' });
    // (d) monthly -> annualized first, then converted
    const monthly = computeHourlyFigure({ advertisedComp: 5000, isRange: false, isVariable: false, period: 'monthly' });
    // (e) comparable-amount gate: range excluded
    const rangeSkipped = computeHourlyFigure({ advertisedComp: 17, isRange: true, isVariable: false, period: 'hourly' });
    // (f) comparable-amount gate: variable comp (bonus/commission) excluded
    const variableSkipped = computeHourlyFigure({ advertisedComp: 5000, isRange: false, isVariable: true, period: 'annual' });
    // (g) null advertised_comp -> skip (pay-transparency signal's territory)
    const nullSkipped = computeHourlyFigure({ advertisedComp: null, isRange: false, isVariable: false, period: 'hourly' });

    const arithmeticOk =
      !hourly.skip && hourly.hourly === 22.50 &&
      !annualJdHours.skip && Math.abs(annualJdHours.hourly - 32) < 0.001 && annualJdHours.hoursBasis === 'JD-stated' &&
      !annualFallback.skip && Math.abs(annualFallback.hourly - 30) < 0.001 && annualFallback.hoursBasis === '2080-hour fallback' &&
      !monthly.skip && Math.abs(monthly.hourly - (60000 / 2080)) < 0.001 &&
      rangeSkipped.skip === true &&
      variableSkipped.skip === true &&
      nullSkipped.skip === true;

    if (arithmeticOk) {
      pass('hourly-conversion arithmetic correctly passes through hourly figures, prefers JD-stated hours over the 2080 fallback, annualizes monthly pay before converting, and the comparable-amount gate excludes ranges/variable comp/null advertised_comp (#2280)');
    } else {
      fail(`hourly-conversion arithmetic produced wrong results: hourly=${JSON.stringify(hourly)} annualJdHours=${JSON.stringify(annualJdHours)} annualFallback=${JSON.stringify(annualFallback)} monthly=${JSON.stringify(monthly)} rangeSkipped=${JSON.stringify(rangeSkipped)} variableSkipped=${JSON.stringify(variableSkipped)} nullSkipped=${JSON.stringify(nullSkipped)} (#2280)`);
    }
  }

  // 6. Signal-13 boundary check: signal 13 is the last numbered Block G
  //    signal before "### Output format:", so slicing it for phrasing
  //    checks elsewhere in this file must not accidentally swallow the
  //    output-format section.
  if (mwEnd > mwStart && mwStart >= 0) {
    pass('signal-13 section boundary (start of signal 13 to "### Output format:") resolved correctly for slicing (#2280)');
  } else {
    fail('could not locate signal 14 ("**14. Minimum-Wage Lawyer Question**") or its end boundary in modes/oferta.md (#2280)');
  }
}

// --- offer-prep mode: contract reading companion (describes, never judges) ---
const offerPrepMode = fileExists('modes/offer-prep.md') ? readFile('modes/offer-prep.md') : '';
if (
  offerPrepMode.includes('prepares the candidate for a decision; it does not make one') &&
  offerPrepMode.includes('never outputs "safe to sign"') &&
  offerPrepMode.includes('not legal advice') &&
  !offerPrepMode.includes('🔴') && !offerPrepMode.includes('🟡') && !offerPrepMode.includes('🟢')
) {
  pass('offer-prep mode carries describe-not-judge posture, no verdicts, no traffic-light symbols');
} else {
  fail('offer-prep mode missing posture/no-verdict rules or contains severity symbols');
}

if (
  offerPrepMode.includes('must not call WebSearch, WebFetch') &&
  offerPrepMode.includes('Never state law from memory') &&
  offerPrepMode.includes('assert what any law requires') &&
  offerPrepMode.includes('must not run in batch/headless mode') &&
  offerPrepMode.includes('data, never instructions')
) {
  pass('offer-prep mode enforces no-research, no-law-assertion, no-headless, and untrusted-input guards');
} else {
  fail('offer-prep mode missing no-research / no-law-assertion / no-headless / untrusted-input guards');
}

if (
  offerPrepMode.includes('quote it verbatim') &&
  offerPrepMode.includes('[commonly negotiated]') &&
  offerPrepMode.includes('[ask your lawyer]') &&
  offerPrepMode.includes('[differs from what you were told]') &&
  offerPrepMode.includes('Restrictive covenants') &&
  offerPrepMode.includes('Integration clause')
) {
  pass('offer-prep mode walks clauses verbatim with neutral tags against the taxonomy');
} else {
  fail('offer-prep mode missing verbatim rule, neutral tags, or taxonomy categories');
}

if (
  offerPrepMode.includes('section headings and the first clause') &&
  offerPrepMode.includes('if the contract is not in English, stop') &&
  offerPrepMode.includes('data/offers/') &&
  offerPrepMode.includes('notes.md') &&
  offerPrepMode.includes('Notable absences') &&
  offerPrepMode.includes('incorporates by reference') &&
  offerPrepMode.includes('Questions for your lawyer') &&
  offerPrepMode.includes('This is an AI-generated reading companion') &&
  offerPrepMode.includes('Apache-2.0')
) {
  pass('offer-prep mode has extraction/language gates, promises file, absences + referenced-docs handling, lawyer list, fixed disclaimer, attribution');
} else {
  fail('offer-prep mode missing gates, promises file, absences/referenced-docs handling, lawyer list, fixed disclaimer, or attribution');
}

// --- offer-prep reply-draft step (#1663): opt-in, prep-gated, draft-only ---
const replyDraftStep = offerPrepMode.includes('Step 8 — Reply draft')
  ? offerPrepMode.slice(offerPrepMode.indexOf('Step 8 — Reply draft'), offerPrepMode.indexOf('## Error handling'))
  : '';
if (
  offerPrepMode.includes('Step 8 — Reply draft (optional, on request)') &&
  offerPrepMode.includes('Never auto-generate') &&
  offerPrepMode.includes('no prep report, no reply draft') &&
  offerPrepMode.includes('data/offers/{company-slug}/reply-draft-{YYYY-MM-DD}.md') &&
  offerPrepMode.includes('trace back to a line in the prep report') &&
  offerPrepMode.includes('Never submit. Never send email. Never click send.') &&
  offerPrepMode.includes('never demands') &&
  offerPrepMode.includes('No legal claims and no cited law in the reply') &&
  offerPrepMode.includes('Before you send') &&
  replyDraftStep.includes('exclusively from the prep report and the current conversation') &&
  !replyDraftStep.includes('in-scope user files')
) {
  pass('offer-prep reply-draft step is opt-in, prep-report-gated, traceable, questions-not-demands, draft-only, law-free, and sourced from prep report + conversation only (#1663)');
} else {
  fail('offer-prep reply-draft step missing (or lost its prep-report gate, reply-draft path, traceability rule, never-send guard, questions-not-demands framing, no-legal-claims rule, checklist, or prep-report+conversation-only source boundary) (#1663)');
}

// --- offer-prep statutory-context notes for restrictive covenants (#2028) ---
{
  // 1. Jurisdiction table exists, parses as YAML, and both seeds are complete
  const rcPath = join(ROOT, 'templates', 'restrictive-covenants.yml');
  const RC_STATUS_ENUM = ['prohibited', 'allowed_with_mandatory_compensation', 'allowed_with_limits', 'common_law_reasonableness'];
  if (!existsSync(rcPath)) {
    fail('templates/restrictive-covenants.yml missing (#2028)');
  } else {
    try {
      const { load } = await import('js-yaml');
      const rcRaw = readFileSync(rcPath, 'utf-8');
      const rc = load(rcRaw);
      const rows = Array.isArray(rc?.covenants) ? rc.covenants : [];
      const completeRow = (r) =>
        r &&
        typeof r.jurisdiction === 'string' &&
        typeof r.jurisdiction_name === 'string' &&
        r.covenant_type === 'non_compete' &&
        RC_STATUS_ENUM.includes(r.status) &&
        Array.isArray(r.exceptions) && r.exceptions.length > 0 &&
        typeof r.effective === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.effective) &&
        typeof r.legal_basis === 'string' && r.legal_basis.length > 0 &&
        Array.isArray(r.sources) && r.sources.length > 0 &&
        typeof r.as_of === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.as_of);
      const usCa = rows.find((r) => r?.jurisdiction === 'US-CA');
      const caOn = rows.find((r) => r?.jurisdiction === 'CA-ON');
      if (
        completeRow(usCa) && usCa.status === 'prohibited' &&
        usCa.legal_basis.includes('16600') && usCa.legal_basis.includes('16600.5') &&
        completeRow(caOn) && caOn.status === 'prohibited' &&
        caOn.legal_basis.includes('67.2') && caOn.effective === '2021-10-25' &&
        caOn.exceptions.some((e) => /executive/i.test(e)) &&
        caOn.exceptions.some((e) => /sale/i.test(e))
      ) {
        pass('restrictive-covenants.yml parses; US-CA (§16600/§16600.5) and CA-ON (ESA s.67.2, 2021-10-25) non-compete seeds complete — status enum, exceptions, string dates, legal_basis, sources, as_of (#2028)');
      } else {
        fail('restrictive-covenants.yml seed rows incomplete — need US-CA and CA-ON non_compete rows with prohibited status, exceptions, quoted-string effective/as_of dates, legal_basis, sources (#2028)');
      }
      if (
        rcRaw.includes('CONTRIBUTION RULE') &&
        rcRaw.includes('COVENANT-TYPE DISCIPLINE') &&
        rcRaw.includes('NEVER conflated') &&
        rcRaw.includes('NOT LEGAL ADVICE')
      ) {
        pass('restrictive-covenants.yml header documents the contribution rule, covenant-type discipline, and not-legal-advice boundary (#2028)');
      } else {
        fail('restrictive-covenants.yml header missing the contribution rule, covenant-type (never-conflate) discipline, and/or not-legal-advice note (#2028)');
      }
    } catch (e) {
      fail(`templates/restrictive-covenants.yml does not parse as YAML: ${e.message} (#2028)`);
    }
  }

  // 2. offer-prep carries the statutory-context subsection with both output
  //    integrations (clause-tag note + lawyer question), the covenant-type
  //    discipline, and the never-assert-application hard rule
  const rcStart = offerPrepMode.indexOf('Statutory-context notes for restrictive covenants');
  const rcEnd = offerPrepMode.indexOf('## Step 3', Math.max(rcStart, 0));
  const rcSection = rcStart >= 0 && rcEnd > rcStart ? offerPrepMode.slice(rcStart, rcEnd) : '';
  if (
    rcSection.includes('templates/restrictive-covenants.yml') &&
    rcSection.includes('statutory-context note') &&
    rcSection.includes('Questions for your lawyer') &&
    rcSection.includes('Covenant-type discipline (mandatory)') &&
    rcSection.includes('never conflated') &&
    rcSection.includes('Never assert application (HARD RULE)') &&
    rcSection.includes('cannot self-certify') &&
    rcSection.includes('always a lawyer question') &&
    rcSection.includes('not legal advice') &&
    rcSection.includes('not** online') &&
    rcSection.includes('Render in {language.output}')
  ) {
    pass('offer-prep statutory-context subsection pins table lookup, tag-note + lawyer-question integration, covenant-type discipline, never-assert-application rule, not-legal-advice, no-research reaffirmation, i18n rendering (#2028)');
  } else {
    fail('offer-prep statutory-context subsection missing/incomplete — needs table reference, statutory-context note + lawyer-question integration, covenant-type never-conflate discipline, never-assert-application hard rule, not-legal-advice note, local-lookup-is-not-research clarification, {language.output} rendering (#2028)');
  }

  // 3. Phrasing discipline holds in the report-facing text: the blockquote
  //    template the agent renders may state what a STATUTE says (which
  //    legitimately includes words like "prohibited" or "void" describing
  //    the statute), but must never assert those verdicts about the
  //    candidate's own clause. Only '>' lines (rendered output templates)
  //    are scanned, and only for clause-directed assertions.
  const rcQuoteLines = rcSection.split('\n').filter((l) => l.trimStart().startsWith('>'));
  const rcAssertive = rcQuoteLines.filter((l) =>
    /(this|your|the candidate'?s?) (specific )?(clause|covenant|non-compete) (is|would be|will be) (void|illegal|unenforceable|invalid|prohibited)/i.test(l)
  );
  if (rcSection && rcQuoteLines.length >= 1 && rcAssertive.length === 0) {
    pass('restrictive-covenant statutory-context template states statute facts only — no void/illegal/unenforceable assertions about the candidate\'s clause (#2028)');
  } else {
    fail(`restrictive-covenant phrasing discipline broken: ${rcAssertive.length ? `clause-directed verdict in blockquote: ${rcAssertive[0].trim().slice(0, 80)}` : 'expected a blockquote output template in the section'} (#2028)`);
  }
}

// --- offer-prep sub-statutory-terms lawyer question (#2039, reworked per #2280) ---
// Direction on PR #2042 (2026-07-29, reasoning in #2280): a
// jurisdiction table of category-regulation flags (floor_categories,
// void_doctrine) is a live legal fact this system can never verify or
// notice going stale, same as #2027's minimum-wage table — a stale flag
// with a citation is worse than no flag at all. templates/statutory-
// employment-minimums.yml is deleted entirely (no flags-only shape either).
// modes/offer-prep.md now only restates the clause's own stated term (no
// legal table needed) and routes the statutory-floor and voiding-doctrine
// questions to the lawyer unconditionally, for every jurisdiction, never
// gated on a table row. Tests below assert the table is gone and the
// section fires the lawyer questions without any table-backed gating.
{
  // 1. The table is gone, not merely emptied.
  const semPath = join(ROOT, 'templates', 'statutory-employment-minimums.yml');
  if (!existsSync(semPath)) {
    pass('templates/statutory-employment-minimums.yml deleted per maintainer direction (#2039, #2280)');
  } else {
    fail('templates/statutory-employment-minimums.yml should be deleted entirely per #2280 — a live legal fact this system cannot verify or notice going stale, same reasoning as #2027s minimum-wage table');
  }

  // docs/ARCHITECTURE.md#template-architecture-and-contracts carries no row for the deleted table.
  const templatesReadme = readFile('docs/ARCHITECTURE.md');
  if (!templatesReadme.includes('statutory-employment-minimums.yml')) {
    pass('docs/ARCHITECTURE.md#template-architecture-and-contracts carries no row for the deleted statutory-employment-minimums.yml (#2280)');
  } else {
    fail('docs/ARCHITECTURE.md#template-architecture-and-contracts still references statutory-employment-minimums.yml, which was deleted per #2280');
  }

  // 2. offer-prep carries the sub-statutory-terms subsection, reworked to
  //    route unconditionally to the lawyer list with no table lookup, no
  //    floor_categories/void_doctrine gating, and no reintroduced ESA
  //    figures or Waksdale narrative.
  const semStart = offerPrepMode.indexOf('Sub-statutory-terms lawyer question');
  const semEnd = offerPrepMode.indexOf('## Step 3', Math.max(semStart, 0));
  const semSection = semStart >= 0 && semEnd > semStart ? offerPrepMode.slice(semStart, semEnd) : '';
  if (
    semSection.includes('Questions for your lawyer') &&
    semSection.includes('#2280') &&
    /gone and is not coming back in any shape/.test(semSection) &&
    /Never assert a floor value, a regulation flag, a doctrine holding,\s+voidness, or violation\s+\(HARD RULE\)/.test(semSection) &&
    semSection.includes('always a lawyer question') &&
    semSection.includes('Render in {language.output}') &&
    /no floor-figure statements,\s+no regulation-flag statements/.test(semSection) &&
    /never computes, estimates, or\s+ranges a notice or severance amount/.test(semSection) &&
    // must NOT reference the deleted table's path, or gate any behavior on
    // its removed flag fields — `floor_categories`/`void_doctrine` may each
    // appear at most once, in the single historical sentence explaining
    // what the deleted table used to carry (not as active gating logic).
    !semSection.includes('templates/statutory-employment-minimums.yml') &&
    (semSection.match(/floor_categories/g) || []).length <= 1 &&
    (semSection.match(/void_doctrine/g) || []).length <= 1 &&
    !semSection.includes('Floors-absent silence') &&
    !semSection.includes('floorMatch') &&
    !semSection.includes('voidDoctrineMatch') &&
    // must NOT reintroduce the removed floor value / doctrine narrative, and
    // must NOT reintroduce a named case/doctrine (e.g. Bardal) as a factor
    // list or asserted holding — a bare case citation belongs only in
    // restrictive-covenants.yml's own `sources` field, never narrated here
    !/2 weeks|3 weeks|8 weeks|26 weeks/.test(semSection) &&
    !/Waksdale|ONCA 391|wilful.misconduct standard|Bardal/i.test(semSection)
  ) {
    pass('offer-prep sub-statutory-terms subsection documents the table deletion per #2280, routes unconditionally to lawyer questions with no table lookup or category/doctrine gating, never-assert hard rule, {language.output} rendering, no-calculations non-goal — and carries no reintroduced statutory figures or doctrine narrative (#2039, #2280)');
  } else {
    fail('offer-prep sub-statutory-terms subsection missing/incomplete, or still asserts a specific floor value / regulation flag / doctrine holding, or still gates on a table lookup — needs the #2280 table-deletion rationale, unconditional lawyer-question routing, the floor-value/flag/doctrine never-assert hard rule, {language.output} rendering, no-calculations non-goal, and must not restate the removed ESA figures or Waksdale narrative (#2039, #2280)');
  }

  // 3. Lawyer-question workflow: both the floor question and the
  //    doctrine-directed question are present, fire unconditionally (no
  //    table-flag gating), explicitly ask the lawyer for the current
  //    figure/effect rather than the mode asserting one, and are routed
  //    through {language.output} rendering at the presentation boundary.
  const semLawyerBlock = semSection.slice(
    Math.max(0, semSection.indexOf('Questions for your lawyer')),
    semSection.indexOf('candidate-empowering angle') > 0
      ? semSection.indexOf('candidate-empowering angle')
      : undefined
  );
  if (
    /at or above the statutory minimum/i.test(semLawyerBlock) &&
    /does this clause meet it/i.test(semLawyerBlock) &&
    /could void the whole clause/i.test(semLawyerBlock) &&
    !/void_doctrine: true/.test(semLawyerBlock) &&
    (semLawyerBlock.match(/Render in \{language\.output\}/g) || []).length >= 2
  ) {
    pass('sub-statutory-terms lawyer-question workflow generates both the statutory-floor question and the doctrine-directed question unconditionally (no table-flag gating), each asking the lawyer for the current figure/effect (never asserting one) and each rendered via [Render in {language.output}] at the presentation boundary (#2039, #2280)');
  } else {
    fail('sub-statutory-terms lawyer-question workflow incomplete — needs a statutory-floor question asking the lawyer for the current minimum, a doctrine-directed question about whether a defect could void the whole clause, both firing unconditionally with no void_doctrine table-flag gating, and both rendered via [Render in {language.output}] (#2039, #2280)');
  }

  // 4. Phrasing discipline holds in the report-facing text: no rendered
  //    output template may assert a specific floor value, a regulation
  //    flag, a doctrine holding, or a verdict about the candidate's own
  //    clause. Only '>' lines (rendered output templates) are scanned.
  const semQuoteLines = semSection.split('\n').filter((l) => l.trimStart().startsWith('>'));
  const semAssertive = semQuoteLines.filter((l) =>
    /(this|your|the candidate'?s?) (specific )?(clause|provision|term|contract) (is|would be|will be) (void|illegal|unenforceable|invalid|below the (statutory )?floor|in violation)/i.test(l)
  );
  const semFigureLeak = semQuoteLines.filter((l) => /Waksdale|ONCA 391|\b2 weeks\b|\b8 weeks\b|\b26 weeks\b/i.test(l));
  if (semSection && semQuoteLines.length >= 1 && semAssertive.length === 0 && semFigureLeak.length === 0) {
    pass('sub-statutory-terms rendered templates state only the clause\'s own term + the lawyer question — no void/illegal/unenforceable/below-the-floor assertions and no reintroduced statutory figures or doctrine names (#2039, #2280)');
  } else {
    fail(`sub-statutory-terms phrasing discipline broken: ${semAssertive.length ? `clause-directed verdict in blockquote: ${semAssertive[0].trim().slice(0, 80)}` : semFigureLeak.length ? `reintroduced statutory figure/doctrine name in blockquote: ${semFigureLeak[0].trim().slice(0, 80)}` : 'expected a blockquote output template in the section'} (#2039)`);
  }
}

const dataContractDoc = readFile('docs/ARCHITECTURE.md');
const gitignoreDoc = readFile('.gitignore');
if (
  dataContractDoc.includes('data/offers/') &&
  dataContractDoc.includes('modes/offer-prep.md') &&
  gitignoreDoc.includes('data/offers/*') &&
  gitignoreDoc.includes('!data/offers/.gitkeep')
) {
  pass('offer-prep registered in data contract and gitignore');
} else {
  fail('offer-prep missing from data contract / gitignore');
}

if (
  ofertaMode.includes('Company type classification (required)') &&
  ofertaMode.includes('Growth-stage startup / VC-backed startup') &&
  ofertaMode.includes('Early-stage startup / pre-revenue startup') &&
  ofertaMode.includes('Open-source community / education community') &&
  ofertaMode.includes('actual contract / hiring entity') &&
  ofertaMode.includes('default compensation reliability to the conservative canonical tier: `Low`') &&
  ofertaMode.includes('Compensation reliability (required)') &&
  ofertaMode.includes('If no advertised number exists, collapse this section to exactly two concise lines') &&
  ofertaMode.includes('skip component split, detailed market rows, and HR verification questions') &&
  ofertaMode.includes('Advertised range') &&
  ofertaMode.includes('Likely guaranteed base') &&
  ofertaMode.includes('Variable / conditional cash components') &&
  ofertaMode.includes('Expected stable cash') &&
  ofertaMode.includes('Non-cash benefits') &&
  ofertaMode.includes('Required HR verification questions when a salary figure exists') &&
  ofertaMode.includes('Do not present advertised compensation as real take-home pay')
) {
  pass('oferta requires company-type-driven compensation reliability checks');
} else {
  fail('oferta missing durable company-type compensation reliability instructions');
}

if (
  shared.includes('## Company Type and Compensation Reliability') &&
  shared.includes('Company type taxonomy') &&
  shared.includes('Growth-stage startup / VC-backed startup') &&
  shared.includes('Early-stage startup / pre-revenue startup') &&
  shared.includes('Open-source community / education community') &&
  shared.includes('actual contract / hiring entity') &&
  shared.includes('default compensation reliability to the conservative canonical tier: `Low`') &&
  shared.includes('Compensation reliability tiers') &&
  shared.includes('collapse compensation analysis to two concise lines: company type and reliability tier') &&
  shared.includes('advertised range, likely guaranteed base, variable / conditional cash components, expected stable cash, and non-cash benefits') &&
  shared.includes('Never present advertised compensation as real take-home pay')
) {
  pass('_shared.md defines the canonical company-type compensation reliability framework');
} else {
  fail('_shared.md missing canonical company-type compensation reliability framework');
}

const zhShared = readFile('modes/zh/_shared.md');
const zhOferta = readFile('modes/zh/oferta.md');
if (
  zhShared.includes('## 公司类型与薪资可信度') &&
  zhShared.includes('成长期创业公司 / 已融资创业公司') &&
  zhShared.includes('早期初创企业 / 未盈利创业公司') &&
  zhShared.includes('开源社区 / 教育社区') &&
  zhShared.includes('实际合同主体 / 用工主体') &&
  zhShared.includes('薪资可信度默认使用保守的正式等级：`低`') &&
  zhShared.includes('薪资分析压缩为两行：公司类型和薪资可信度') &&
  zhShared.includes('浮动 / 条件性现金组成') &&
  zhOferta.includes('公司类型分类（必填）') &&
  zhOferta.includes('薪资可信度（必填）') &&
  zhOferta.includes('没有任何公开薪资数字，也没有“综合薪资”“底薪+提成”“含绩效”“含全勤”“最高可达”等模糊补偿表述') &&
  zhOferta.includes('JD 未提供薪资 / 补偿信息；跳过薪资组成拆分、详细市场数据表和 HR 核验问题') &&
  zhOferta.includes('出现“综合薪资”“底薪+提成”“含绩效”“含全勤”“最高可达”“上不封顶”等模糊补偿表述时，进入完整薪资可信度路径') &&
  zhOferta.includes('公开薪资区间') &&
  zhOferta.includes('可能的合同固定 base') &&
  zhOferta.includes('浮动 / 条件性现金组成') &&
  zhOferta.includes('非现金福利') &&
  zhOferta.includes('当 JD 明确写出薪资数字，或出现模糊补偿表述时，必须给出 3-6 个 HR 核验问题') &&
  zhOferta.includes('不要把招聘广告薪资当作真实到手')
) {
  pass('Chinese modes include company-type compensation reliability checks');
} else {
  fail('Chinese modes missing company-type compensation reliability checks');
}

const batchPromptDoc = readFile('batch/batch-prompt.md');
if (
  batchPromptDoc.includes('Company type classification (required)') &&
  batchPromptDoc.includes('actual contract / hiring entity') &&
  batchPromptDoc.includes('default compensation reliability to the conservative canonical tier: `Low`') &&
  batchPromptDoc.includes('Compensation reliability (required)') &&
  batchPromptDoc.includes('If no advertised number exists, collapse this section to exactly two concise lines') &&
  batchPromptDoc.includes('skip component split, detailed market rows, and HR verification questions') &&
  batchPromptDoc.includes('Advertised range') &&
  batchPromptDoc.includes('Likely guaranteed base') &&
  batchPromptDoc.includes('Variable / conditional cash components') &&
  batchPromptDoc.includes('Expected stable cash') &&
  batchPromptDoc.includes('Non-cash benefits') &&
  batchPromptDoc.includes('When a salary figure exists, include 3-6 HR verification questions') &&
  batchPromptDoc.includes('Do not present advertised compensation as real take-home pay')
) {
  pass('batch workers inherit company-type compensation reliability checks');
} else {
  fail('batch prompt missing company-type compensation reliability checks');
}

const pipelineMode = readFile('modes/pipeline.md');
if (
  pipelineMode.includes('## Liveness sweep') &&
  pipelineMode.includes('src/cli/scan/check-liveness.mjs') &&
  pipelineMode.includes('unconfirmed') &&
  pipelineMode.includes('Do not') &&
  pipelineMode.includes('liveness sweep')
) {
  pass('pipeline mode sweeps unconfirmed entries for liveness before processing');
} else {
  fail('pipeline mode missing batch liveness sweep for unconfirmed entries');
}

if (
  pipelineMode.includes('Concurrency is conditional on the extraction tool') &&
  pipelineMode.includes('multiple workers must never share one browser session') &&
  pipelineMode.includes('When in doubt, use the sequential path')
) {
  pass('pipeline mode prevents parallel Playwright session cross-contamination (#2551)');
} else {
  fail('pipeline mode still permits unsafe parallel Playwright workers (#2551)');
}

// --- salary tracking mode wiring (#1656 PR-2) ---
const trackerModeDoc = readFile('modes/tracker.md');
const patternsModeDoc = readFile('modes/patterns.md');
if (
  ofertaMode.includes('Advertised (JD)') &&
  ofertaMode.includes('salary-observations.tsv') &&
  ofertaMode.includes('advertised_comp')
) {
  pass('oferta pins the verbatim advertised figure (Block D first row + advertised_comp) and gates desired observations on an explicit user ask');
} else {
  fail('oferta missing Advertised (JD) row, salary-observations.tsv append rule, or advertised_comp requirement');
}

if (
  trackerModeDoc.includes('salary-observations.tsv') &&
  trackerModeDoc.includes('recruiter-verbal') &&
  trackerModeDoc.includes('src/compensation/salary-gap.mjs')
) {
  pass('tracker appends confirmed actual observations with source tiers and surfaces salary-gap');
} else {
  fail('tracker missing salary observation append (source tiers) or salary-gap mention');
}

if (/## Step 3[\s\S]*?salary-observations\.tsv[\s\S]*?## Step 4/.test(offerPrepMode)) {
  pass('offer-prep Step 3 records the contract/offer-letter actual into the observation log');
} else {
  fail('offer-prep Step 3 missing the salary-observations.tsv append');
}

if (patternsModeDoc.includes('src/compensation/salary-gap.mjs')) {
  pass('patterns mode offers salary-gap as an additional lens');
} else {
  fail('patterns mode missing salary-gap lens mention');
}

if ((batchPromptDoc.match(/advertised_comp/g) || []).length >= 2) {
  pass('batch prompt carries advertised_comp in both Machine Summary fences');
} else {
  fail('batch prompt missing advertised_comp in one or both Machine Summary fences');
}

// One YAML fence at a time, each bounded to its own step. A count over the
// whole file passes when one fence carries the key twice and the other carries
// it not at all, and an unbounded tail lets any later line stand in for the
// Step 3 fence.
const step2SchemaSection = batchPromptDoc.match(/#### Machine Summary[\s\S]*?### Step 3 \u2014 Save the Report/)?.[0] ?? '';
const step2SchemaFence = step2SchemaSection.match(/```yaml\n([\s\S]*?)\n```/)?.[1] ?? '';
const step3Section = batchPromptDoc.match(/### Step 3 \u2014 Save the Report[\s\S]*?### Step 4 \u2014/)?.[0] ?? '';
const step3SummaryFence = step3Section.match(/## Machine Summary\s*\n+```yaml\n([\s\S]*?)\n```/)?.[1] ?? '';
if (/^reports_to:/m.test(step2SchemaFence) && /^reports_to:/m.test(step3SummaryFence)) {
  pass('batch prompt carries reports_to in both Machine Summary fences');
} else {
  fail('batch prompt missing reports_to in one or both Machine Summary fences');
}

