// tests/titles-mode-and-resolvers.test.ts — titles mode's behavioral
// contract (#1632: evidence-required suggestions, confirm gate,
// user-layer-only writes, per-keyword removal reasons, cv.md-derived
// empty-list fallback), its AGENTS.md/DATA_CONTRACT
// registration, the CV template resolver CLI (cv-templates.mjs), and the
// run() script-timeout budget consistency guard. The pipeline-lock, CV template
// and cover-letter resolver unit tests are their own discovered suites.
//
// Extracted from the retired test-all.mjs (Taiga SCOPE Story #2 / Task #14).
import { PROCESS_TIMEOUT_MS } from './support/process-timeout.ts';
import { existsSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { pass, fail, run, fileExists, DEFAULT_SCRIPT_TIMEOUT_MS, ROOT, NODE } from './helpers.mjs';

// Local to this suite (mirrors the retired test-all.mjs readFile helper): reads a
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

// ── 58. TITLES MODE (#1632) ─────────────────────────────────────
// CV → adjacent job-title suggestions → confirm-gated portals.yml writes.
// The mode is judgment-only (no script), so these checks pin the behavioral
// contract: evidence-required suggestions, the confirm gate, user-layer-only
// writes, and dedup that mirrors the scan.ts matcher.

console.log('\n58. Titles mode (#1632)');

try {
  const titlesMode = readFile('modes/titles.md');
  // Whitespace-normalized view so pinned phrases survive markdown re-wrapping.
  const titlesFlat = titlesMode.replace(/\s+/g, ' ');

  if (
    titlesMode.includes('**Lateral**') &&
    titlesMode.includes('**Stretch**') &&
    titlesMode.includes('**Pivot**')
  ) {
    pass('titles mode defines the Lateral / Stretch / Pivot axes');
  } else {
    fail('titles mode missing one of the Lateral / Stretch / Pivot axis definitions');
  }

  if (
    titlesMode.includes('quoted verbatim') &&
    titlesMode.includes('gap note') &&
    titlesMode.includes('Market-reality note') &&
    titlesMode.includes('Never invent experience')
  ) {
    pass('titles mode requires verbatim CV evidence, gap + market-reality notes, and forbids invention');
  } else {
    fail('titles mode missing the evidence-required output contract (verbatim quotes / gap note / market-reality note / never invent)');
  }

  if (
    titlesFlat.includes('exact YAML diff') &&
    titlesFlat.includes('Never write to `portals.yml` without explicit user confirmation') &&
    titlesFlat.includes('the only file this mode writes by default') &&
    titlesFlat.includes('keywords, not raw titles')
  ) {
    pass('titles mode confirm gate: exact YAML diff, explicit confirmation, portals.yml default-only, keywords not raw titles');
  } else {
    fail('titles mode missing the confirm-gate contract (diff preview / explicit confirmation / portals.yml default-only / keywords)');
  }

  if (
    titlesMode.includes('breadth warning') &&
    titlesMode.includes('"Solutions Architect", never bare "Architect"')
  ) {
    pass('titles mode warns about substring-dangerous keywords (Solutions Architect vs bare Architect)');
  } else {
    fail('titles mode missing the substring-breadth warning for proposed keywords');
  }

  if (
    titlesMode.includes('src/scan/legacy-scan.ts') &&
    titlesMode.includes('case-insensitive substring') &&
    titlesMode.includes('deal-breakers') &&
    titlesMode.includes('modes/_profile.md')
  ) {
    pass('titles mode dedups against existing keywords via scan.ts semantics and filters by _profile.md deal-breakers');
  } else {
    fail('titles mode missing the scan.ts-mirroring dedup rule or the deal-breaker filter');
  }

  if (
    titlesMode.includes('cv.md') &&
    titlesMode.includes('config/profile.yml') &&
    titlesMode.includes('title_filter.positive')
  ) {
    pass('titles mode reads cv.md, profile archetypes, and the current title_filter.positive');
  } else {
    fail('titles mode missing required inputs (cv.md / config/profile.yml / title_filter.positive)');
  }

  if (
    titlesMode.includes('fit: adjacent') &&
    titlesMode.includes('only if the user asks')
  ) {
    pass('titles mode offers fit: adjacent archetypes only on explicit user request (no default profile write)');
  } else {
    fail('titles mode missing the ask-first rule for fit: adjacent archetype writes');
  }

  if (
    titlesFlat.includes('Separately-confirmed exception') &&
    titlesFlat.includes('own YAML diff and its own separate confirmation') &&
    titlesFlat.includes('never bundle the `portals.yml` and `config/profile.yml` writes into one confirmation')
  ) {
    pass('titles mode gates config/profile.yml archetype writes behind a separate diff + confirmation (never bundled)');
  } else {
    fail('titles mode missing the separately-confirmed exception for config/profile.yml archetype writes');
  }

  if (
    titlesFlat.includes('`config/profile.yml` or `modes/_profile.md` missing → **hard stop**: do not generate suggestions') &&
    titlesFlat.includes('can propose exactly what the user excluded')
  ) {
    pass('titles mode hard-stops on missing config/profile.yml or modes/_profile.md (deal-breakers unavailable)');
  } else {
    fail('titles mode should hard stop (not best-effort from cv.md) when config/profile.yml or modes/_profile.md is missing');
  }

  if (titlesMode.includes('#1353')) {
    pass('titles mode defers negative-keyword precision guards to #1353');
  } else {
    fail('titles mode should state it proposes no negative keywords (deferred to #1353)');
  }

  if (
    titlesMode.includes('SCOPE scan') &&
    titlesMode.includes('upskill')
  ) {
    pass('titles mode suggests scan after the filter grows and upskill against a stretch title');
  } else {
    fail('titles mode missing follow-up suggestions (scan / upskill)');
  }

  if (
    titlesMode.includes('onboarding') &&
    titlesMode.includes('templates/portals.example.yml')
  ) {
    pass('titles mode handles missing cv.md (onboarding) and missing portals.yml (create from template)');
  } else {
    fail('titles mode missing error handling for absent cv.md / portals.yml');
  }

  // A mode that can only ADD keeps whatever the list started as — on day zero
  // that is the template's 37, copied on doctor's instruction. #2751.
  if (
    titlesFlat.includes('may be proposed for removal on exactly one ground') &&
    titlesFlat.includes('`cv.md` does not support it')
  ) {
    pass('titles mode can retire a keyword, on CV evidence alone');
  } else {
    fail('titles mode should be able to propose removals, grounded in cv.md');
  }

  // The user-layer guarantee. portals.yml may hold an evening of hand-pruning,
  // so removal is per-keyword and confirmed, never a regeneration.
  if (
    titlesFlat.includes('There is no bulk "replace" and no silent rewrite') &&
    titlesFlat.includes('one keyword at a time')
  ) {
    pass('titles mode never regenerates a curated portals.yml — removals are per-keyword and confirmed');
  } else {
    fail('titles mode missing the no-silent-rewrite guarantee for the user-layer portals.yml');
  }

  // Emptying `positive` makes the scanner match every posting on every board —
  // strictly worse than the wrong keyword the removal was meant to fix.
  // The failure mode that makes removal dangerous: reading "cv.md does not
  // support it" as a string test. On one real setup 39 of 49 curated keywords
  // are absent from cv.md as strings, and most of them are correct. #2751.
  if (
    titlesFlat.includes('never that it contains the word') &&
    titlesFlat.includes('plausible candidate for a posting carrying this keyword')
  ) {
    pass('titles mode defines removal support as capability, not wording');
  } else {
    fail('titles mode must say that CV support means the capability, not the literal keyword');
  }

  // A phrase search proves the document MENTIONS a protection, not that it
  // GRANTS one: 'the last remaining positive keyword' matches a sentence
  // permitting its removal exactly as well as one forbidding it. Scope each
  // check to the prohibition block, so a protection that drifts out of
  // "Never remove:" fails here instead of passing on its own wording.
  const neverStart = titlesFlat.indexOf('Never remove:');
  const neverEnd = titlesFlat.indexOf('Show removals under their own heading');
  const neverRemove =
    neverStart >= 0 && neverEnd > neverStart ? titlesFlat.slice(neverStart, neverEnd) : '';
  if (
    neverRemove.includes('the last remaining positive keyword') &&
    neverRemove.includes('`title_filter.negative`') &&
    neverRemove.includes('the user added during this session')
  ) {
    pass(
      'titles mode forbids removing the last positive keyword, the negative list and user-added keywords — inside the prohibition block, not merely somewhere in the document',
    );
  } else {
    fail(
      'titles mode must list the last positive keyword, title_filter.negative and user-added keywords under "Never remove:"',
    );
  }

  // Every removal carries its own stated reason in both branches — that is what
  // makes the diff reviewable rather than a list the user has to trust.
  if (
    titlesFlat.includes('list them individually with the reason') &&
    titlesFlat.includes('it still goes through the diff with its reason')
  ) {
    pass('titles mode attaches a reason to each proposed removal, in both the template and edited cases');
  } else {
    fail('titles mode should require a per-removal reason rather than a bare removal list');
  }

  // portals.yml stores keywords and not who wrote them, so "the user added this
  // in a previous run" is unknowable. The mode must say so, otherwise unknowable
  // reads as false and a curated keyword loses its protection. #2751.
  if (
    titlesFlat.includes('`portals.yml` records no provenance') &&
    titlesFlat.includes('treat it as unknowable rather than as false') &&
    titlesFlat.includes('inference, not a record')
  ) {
    pass('titles mode treats keyword ownership as unknowable, never inferring the template from silence');
  } else {
    fail('titles mode must state that portals.yml records no provenance, so unknown ownership defaults to keep');
  }

  // The way out of an empty list is the CV this mode already reads; the
  // template is the second option, not the first (#2751).
  if (
    titlesFlat.includes('derive the list from `cv.md` here rather than sending the user away') &&
    titlesFlat.includes('or start from an example and edit it')
  ) {
    pass('titles mode answers an empty positive list from cv.md, with the template offered second');
  } else {
    fail('titles mode should derive from cv.md on an empty list rather than pointing at the template first');
  }

  if (titlesFlat.includes('ONE diff under separate headings')) {
    pass('titles mode shows additions and removals in one diff, under separate headings');
  } else {
    fail('titles mode should show removals under their own heading in the same diff');
  }
} catch (e) {
  fail(`modes/titles.md missing or unreadable: ${e.message}`);
}

try {
  const dataContract = readFile('docs/ARCHITECTURE.md');
  if (dataContract.includes('modes/titles.md')) {
    pass('DATA_CONTRACT.md lists modes/titles.md as a system-layer file');
  } else {
    fail('DATA_CONTRACT.md missing the modes/titles.md system-layer row');
  }
} catch (e) {
  fail(`titles mode registration checks crashed: ${e.message}`);
}

console.log('\n59. CV template resolver (cv-templates.mjs)');
{
  // The cv-templates.mjs unit tests are tests/cv-templates.test.ts, discovered directly.
  const listed = run(NODE, ['src/cv/templates.mjs', 'list', 'cv']);
  if (listed && listed.includes('"name"')) pass('CLI: list cv returns JSON');
  else fail('CLI: list cv did not return JSON');

  // Hermetic: point at a nonexistent profile so this exercises the unset -> base
  // fallback regardless of the developer's real config/profile.yml (cv.template).
  const noProfile = { env: { ...process.env, SCOPE_PROFILE: join(tmpdir(), 'scope-no-such-profile.yml') } };
  const resolved = run(NODE, ['src/cv/templates.mjs', 'resolve', 'cv'], noProfile);
  if (resolved && resolved.endsWith('cv-template.html')) pass('CLI: resolve cv (unset) -> base template');
  else fail(`CLI: resolve cv (unset) unexpected: ${resolved}`);
}

console.log('\n59c. The exported script budget matches the one run() enforces');
{
  // DEFAULT_SCRIPT_TIMEOUT_MS and the `timeout: PROCESS_TIMEOUT_MS` literal inside run() are
  // the same number held in two places, because that execFileSync call is kept
  // byte-identical on purpose — editing it makes CodeQL re-attribute its
  // long-standing "uncontrolled command line" finding to whichever PR touched
  // the line. A comment asks the two to stay in step, and a comment is not a
  // mechanism: if they drift, the slow-script warning starts measuring against
  // a budget nobody is enforcing, and the first sign is a script killed at a
  // limit the suite never mentioned. Read the literal back and compare.
  // Anchored on run()'s own `(exe, args, …)` call signature rather than on
  // `execFileSync` alone: that file has six other execFileSync calls, and a
  // pattern that takes the FIRST match would start comparing against whichever
  // one grows a `timeout:` first — a guard quietly measuring the wrong number,
  // which is worse than no guard because it still reports green.
  //
  // Zero or several matches is therefore a failure in its own right, not a
  // reason to fall back to a best guess.
  const helpersSrc = readFileSync(join(ROOT, 'tests', 'helpers.mjs'), 'utf-8');
  const enforced = [...helpersSrc.matchAll(/execFileSync\(\s*exe\s*,\s*args\s*,\s*\{[^}]*?timeout:\s*(\d+)/g)];
  if (enforced.length !== 1) {
    fail(`expected exactly one timeout literal in run()'s execFileSync call, found ${enforced.length}`
      + ' — if that call was refactored or duplicated, update this check alongside it');
  } else if (Number(enforced[0][1]) === DEFAULT_SCRIPT_TIMEOUT_MS) {
    pass(`run()'s enforced timeout (${enforced[0][1]}ms) matches the exported DEFAULT_SCRIPT_TIMEOUT_MS`);
  } else {
    fail(`budget drift: run() enforces ${enforced[0][1]}ms but DEFAULT_SCRIPT_TIMEOUT_MS is ${DEFAULT_SCRIPT_TIMEOUT_MS}ms`);
  }
}

// 60. The cover-letter template resolver unit tests are tests/cover-resolver.test.ts, discovered directly.


