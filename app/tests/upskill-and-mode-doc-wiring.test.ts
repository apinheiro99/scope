// tests/upskill-and-mode-doc-wiring.test.ts — upskill mode's Learning Plan
// trust model (#1740 phase 2b: search-result-or-nothing grounding,
// deterministic degradation, ephemeral resources, write-time URL liveness,
// hard search budget, free-first with explicit failure, effort estimates
// from stated length only, scope boundary vs training), and cross-mode
// wiring for company-history.ts, funnel-velocity.ts, and the contacts
// phonebook (contacto.md <-> contacts.mjs).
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
const ofertaMode = readFile('modes/oferta.md');
const trackerModeDoc = readFile('modes/tracker.md');
const patternsModeDoc = readFile('modes/patterns.md');

// ── upskill Learning Plan trust model (#1740, phase 2b) ──
// The learning plan (Step 3) layers web-searched resources onto the phase-1 gap
// heatmap. Its eight trust-model promises are load-bearing: each is frozen here
// so a future edit to modes/upskill.md can't silently drop a guarantee. Match a
// stable keyword phrase per rule, not whole paragraphs.
const upskillModeDoc = readFile('modes/upskill.md');

// The phase-2 "coming later" placeholder must be gone — the plan ships now.
// Reject ANY pending-wording variant about the learning plan (coming later,
// pending, coming soon, not yet, unavailable/not available, TBD, WIP, in
// progress, TODO, ships in phase 2), not just one narrow phrasing, and ALSO
// catch standalone pending-phase wording near the plan (e.g. "phase 2b
// pending", "planned for phase 2b"), so a regressing edit can't reintroduce a
// "not yet" placeholder in either form.
// Scope the negative pending-checks to ONLY the `## Learning Plan` section
// (heading → next `## ` or EOF), so unrelated changelog/example content
// elsewhere in the doc can't falsely trigger a pending failure. The positive
// "section exists" check below still runs against the whole doc.
const upskillLpMatch = upskillModeDoc.match(/^## Learning Plan\b[\s\S]*?(?=^## |(?![\s\S]))/m);
const upskillLpSection = upskillLpMatch ? upskillLpMatch[0] : '';
const upskillLearningPlanPending =
  /learning plan[^\n]*(?:coming|later|pending|soon|todo|phase 2|not yet|not available|unavailable|tbd|wip|in progress)/i.test(upskillLpSection) ||
  /ships in phase 2/i.test(upskillLpSection) ||
  /phase\s*2b?\b[^\n]*(?:pending|coming|planned|later|tbd)/i.test(upskillLpSection) ||
  /(?:pending|planned|upcoming)\b[^\n]*phase\s*2b?/i.test(upskillLpSection);
if (
  !upskillLearningPlanPending &&
  upskillModeDoc.includes('## Learning Plan')
) {
  pass('upskill: learning plan ships (no "phase 2 pending"/"coming later"/TODO placeholder; report template has a Learning Plan section)');
} else {
  fail('upskill: learning plan still marked pending (phase-2/coming-later/TODO variant) or missing the Learning Plan template section');
}

// Rule 1 — search-result-or-nothing grounding + explicit skip on weak/absent search.
if (
  upskillModeDoc.includes('Search-result-or-nothing') &&
  upskillModeDoc.includes('skip the Learning Plan section')
) {
  pass('upskill trust rule 1: resources must come from a web-search result, else skip the section explicitly');
} else {
  fail('upskill trust rule 1 (search-result-or-nothing grounding) missing');
}

// Rule 2 — deterministic degradation: heatmap + Suggested Order still ship without resources.
if (
  upskillModeDoc.includes('Deterministic degradation') &&
  upskillModeDoc.includes('heatmap + Suggested Order still ship')
) {
  pass('upskill trust rule 2: deterministic degradation — heatmap + Suggested Order ship without the plan');
} else {
  fail('upskill trust rule 2 (deterministic degradation) missing');
}

// Rule 3 — ephemeral, non-versioned resources; only gap tiers stable across runs.
if (upskillModeDoc.includes('regenerated fresh every run, never diffed')) {
  pass('upskill trust rule 3: resources are ephemeral (regenerated fresh, never diffed across runs)');
} else {
  fail('upskill trust rule 3 (ephemeral / non-versioned resources) missing');
}

// Rule 4 — write-time URL liveness via the check-liveness pattern; dead links excluded.
if (
  upskillModeDoc.includes('Write-time URL liveness') &&
  upskillModeDoc.includes('src/liveness/core.mjs') &&
  upskillModeDoc.includes('dead links never enter the report')
) {
  pass('upskill trust rule 4: write-time URL liveness via check-liveness pattern; dead links excluded');
} else {
  fail('upskill trust rule 4 (write-time URL liveness) missing');
}

// Rule 5 — hard search budget: 2/gap, ~12/run, include the current year.
if (
  upskillModeDoc.includes('Max 2 searches per gap') &&
  upskillModeDoc.includes('~12 searches per aggregate run') &&
  upskillModeDoc.includes('current year in queries')
) {
  pass('upskill trust rule 5: hard search budget (max 2/gap, ~12/run, current year in queries)');
} else {
  fail('upskill trust rule 5 (hard search budget) missing');
}

// Rule 6 — free-first with explicit failure; never silently substitute a paid resource.
if (
  upskillModeDoc.includes('Free-first with explicit failure') &&
  upskillModeDoc.includes('never silently substitutes a paid resource')
) {
  pass('upskill trust rule 6: free-first with explicit failure (no silent paid substitution)');
} else {
  fail('upskill trust rule 6 (free-first with explicit failure) missing');
}

// Rule 7 — effort estimates only from the resource's own stated length.
if (
  upskillModeDoc.includes("resource's own stated length") &&
  upskillModeDoc.includes('never invented')
) {
  pass('upskill trust rule 7: effort estimates only from the resource\'s own stated length, never invented');
} else {
  fail('upskill trust rule 7 (effort from stated length only) missing');
}

// Rule 8 — scope boundary: link to SCOPE training; never run training's scoring.
if (
  upskillModeDoc.includes('SCOPE training {name}') &&
  upskillModeDoc.includes('6-dimension scoring') &&
  upskillModeDoc.includes('`upskill` finds; `training` judges')
) {
  pass('upskill trust rule 8: scope boundary — links to SCOPE training, never runs training scoring');
} else {
  fail('upskill trust rule 8 (scope boundary: upskill finds, training judges) missing');
}

// --- company-history.ts wiring across mode docs (Task 6) ---
const followupModeDoc = readFile('modes/followup.md');

if (
  ofertaMode.includes('src/analytics/company-history.ts') &&
  ofertaMode.includes('Prior-contact FYI') &&
  ofertaMode.includes('Not a legitimacy signal')
) {
  pass('oferta mode wires company-history.ts and keeps the prior-contact FYI out of the legitimacy tier');
} else {
  fail('oferta mode missing company-history.ts reference, the "Prior-contact FYI" block, or the "Not a legitimacy signal" guardrail');
}

// Hygiene must not just be mentioned — it must be documented BEFORE the
// aged-Applied cards are consumed (the documented precedence is the guard
// against drawing conclusions from stale tracker rows). Anchor to the exact
// cue line so an unrelated "hygiene" mention elsewhere cannot satisfy this.
const patternsHygieneIdx = patternsModeDoc.indexOf('Hygiene first, always.');
const patternsAgedIdx = patternsModeDoc.indexOf('aged-Applied');
if (
  patternsModeDoc.includes('src/analytics/company-history.ts') &&
  patternsHygieneIdx !== -1 && patternsAgedIdx !== -1 &&
  patternsHygieneIdx < patternsAgedIdx
) {
  pass('patterns mode adds the company-history lens with hygiene documented before aged-Applied cards');
} else {
  fail('patterns mode missing company-history.ts lens, the "Hygiene first, always." cue, aged-Applied mention, or hygiene-before-aged-Applied ordering');
}

if (followupModeDoc.includes('src/analytics/company-history.ts') && followupModeDoc.includes('silent-on-you')) {
  pass('followup mode references both company-history.ts and the silent-on-you label when setting expectations');
} else {
  fail('followup mode must reference BOTH company-history.ts and silent-on-you');
}

if (trackerModeDoc.includes('src/analytics/company-history.ts') && trackerModeDoc.includes('silent-on-you')) {
  pass('tracker mode offers company-history.ts when a silent-on-you company is present');
} else {
  fail('tracker mode missing company-history.ts reference or the silent-on-you trigger');
}

// Note: Block G's reposting signal in _shared.md/oferta.md is intentionally
// sourced from scan-history.tsv (agent-observable), NOT routed through
// company-history.ts — every legitimacy Source must be observable without
// executing a script that could silently fail. See PR #1712 review.

// Funnel-calibration wiring (#status-ledger): the lens must be offered where
// the data lives, and the honesty rules must survive as mode text, not just
// script output.
if (
  patternsModeDoc.includes('src/analytics/funnel-velocity.ts') &&
  patternsModeDoc.includes('selection-bias') &&
  patternsModeDoc.includes('n=20')
) {
  pass('patterns mode offers the funnel-calibration lens with its honesty rules');
} else {
  fail('patterns mode missing funnel-velocity lens, selection-bias note, or n=20 claim gate');
}

if (
  trackerModeDoc.includes('src/analytics/funnel-velocity.ts') &&
  trackerModeDoc.includes('src/cli/tracker/set-status.ts') &&
  trackerModeDoc.includes('--on')
) {
  pass('tracker mode surfaces funnel-velocity and routes status changes through set-status --on');
} else {
  fail('tracker mode missing funnel-velocity mention or set-status/--on routing');
}

if (followupModeDoc.includes('src/analytics/funnel-velocity.ts') && followupModeDoc.includes('--on')) {
  pass('followup mode cross-references the waiting block and --on event dating');
} else {
  fail('followup mode missing funnel-velocity waiting cross-reference or --on');
}

const applyModeDoc = readFile('modes/apply.md');
if (applyModeDoc.includes('--on YYYY-MM-DD')) {
  pass('apply Step 9 documents --on for backdated submissions');
} else {
  fail('apply mode missing --on backdating hint in Step 9');
}

// --- contacts phonebook wiring (src/contacts/service.mjs <-> contacto mode) ---
const contactoModeDoc = readFile('modes/contacto.md');

if (
  contactoModeDoc.includes('data/contacts.tsv') &&
  contactoModeDoc.includes('src/contacts/service.mjs --vcf') &&
  /never save|never auto-save/i.test(contactoModeDoc)
) {
  pass('contacto offers to save identified contacts (user-confirmed, never auto) and surfaces the vCard export');
} else {
  fail('contacto missing the save-to-contacts.tsv step, the no-auto-save rule, or the src/contacts/service.mjs --vcf mention');
}

