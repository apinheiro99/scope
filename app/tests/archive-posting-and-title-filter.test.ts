// tests/archive-posting-and-title-filter.test.ts — src/postings/archive.ts's
// CLI contract (URL company detection, --report keying, argument validation,
// a gated live-render smoke test behind Playwright availability) and
// scan.ts's title-filter acronym word-boundary matching (incl. #2544
// AND-groups).
//
// Extracted verbatim from test-all.mjs (Taiga SCOPE Story #2 / Task #14).
import { existsSync, readdirSync, statSync, unlinkSync } from 'fs';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { pass, fail, warn, run, ROOT, NODE } from './helpers.mjs';
import { systemToday } from '../src/system-time.ts';

// ── 12. ARCHIVE-POSTING ─────────────────────────────────────────

console.log('\n12. src/postings/archive.ts');

const todayStr = systemToday(); // the operational day (America/New_York), not the UTC day (Taiga Story #362)

// dry-run: URL-based company detection across each supported ATS
for (const [url, expected] of [
  ['https://boards.greenhouse.io/openai/jobs/123', 'openai'],
  ['https://jobs.ashbyhq.com/ElevenLabs/abc',      'elevenlabs'],
  ['https://jobs.lever.co/retool/xyz',              'retool'],
  ['https://jobs.eu.lever.co/retool-eu/xyz',         'retool-eu'],
]) {
  const out = run(NODE, ['src/postings/archive.ts', '--dry-run', url]);
  const { hostname } = new URL(url);
  out?.toLowerCase().includes(expected)
    ? pass(`dry-run: company detected from ${hostname}`)
    : fail(`dry-run: company not detected from ${hostname}`);
}

// dry-run: --company / --role overrides win over URL detection
const overrideOut = run(NODE, [
  'src/postings/archive.ts', '--dry-run',
  'https://jobs.lever.co/retool/xyz', '--company=Acme', '--role=Staff Engineer',
]);
overrideOut?.includes('Acme') && overrideOut?.includes('staff-engineer')
  ? pass('dry-run: --company and --role overrides respected')
  : fail('dry-run: --company / --role overrides not reflected in output');

// dry-run: output always contains a local:jds/ reference and today's date
const refOut = run(NODE, ['src/postings/archive.ts', '--dry-run', 'https://boards.greenhouse.io/openai/jobs/123']);
refOut?.includes('local:jds/') && refOut?.includes(todayStr)
  ? pass('dry-run: local:jds/ reference and date emitted')
  : fail('dry-run: reference or date missing from output');

// argument validation: no args → shows help, exits 0
run(NODE, ['src/postings/archive.ts']) !== null
  ? pass('no-args: exits 0 (shows help)')
  : fail('no-args: should exit 0 and print help');

// argument validation: a trailing --report must not be dropped. It used to fall
// through the parser and archive the posting with no report prefix — silently
// unfindable, the exact failure --report exists to prevent.
run(NODE, ['src/postings/archive.ts', '--dry-run', 'https://boards.greenhouse.io/openai/jobs/123', '--report']) === null
  ? pass('trailing --report: exits non-zero instead of archiving unkeyed')
  : fail('trailing --report: should exit non-zero, not archive without a report prefix');

// argument validation: both --report forms still key the capture
for (const argv of [['--report', '4'], ['--report=4']]) {
  const keyed = run(NODE, ['src/postings/archive.ts', '--dry-run', 'https://boards.greenhouse.io/openai/jobs/123', ...argv]);
  keyed?.includes('jds/004-')
    ? pass(`${argv.join(' ')}: capture is keyed to the report`)
    : fail(`${argv.join(' ')}: capture missing the 004- report prefix`);
}

// argument validation: flag without URL → exits non-zero
run(NODE, ['src/postings/archive.ts', '--dry-run']) === null
  ? pass('flag-without-url: exits non-zero (URL required)')
  : fail('flag-without-url: should exit non-zero when URL is missing');

// argument validation: --company without URL → exits non-zero
run(NODE, ['src/postings/archive.ts', '--company=Acme']) === null
  ? pass('--company without URL: exits non-zero')
  : fail('--company without URL: should exit non-zero');

// --report: keys the capture to a report number so it resolves on a later day (#134)
const reportEqOut = run(NODE, ['src/postings/archive.ts', '--dry-run', '--report=42', 'https://boards.greenhouse.io/openai/jobs/123']);
reportEqOut?.includes('jds/042-')
  ? pass('--report=N: filename carries the zero-padded report number')
  : fail('--report=N: report prefix missing from filename');

// The space-separated form must consume its value; otherwise the bare-argument
// branch takes it as the URL and the real URL is silently dropped.
const reportSpaceOut = run(NODE, ['src/postings/archive.ts', '--dry-run', '--report', '42', 'https://boards.greenhouse.io/openai/jobs/123']);
reportSpaceOut?.includes('jds/042-') && reportSpaceOut?.toLowerCase().includes('openai')
  ? pass('--report N: value consumed, URL still parsed')
  : fail('--report N: swallowed the URL or dropped the report number');

// omitting --report leaves the historical filename shape untouched
const noReportOut = run(NODE, ['src/postings/archive.ts', '--dry-run', 'https://boards.greenhouse.io/openai/jobs/123']);
noReportOut?.includes(`jds/${todayStr}_`)
  ? pass('no --report: filename shape unchanged')
  : fail('no --report: filename shape regressed');

run(NODE, ['src/postings/archive.ts', '--dry-run', '--report=abc', 'https://boards.greenhouse.io/openai/jobs/123']) === null
  ? pass('--report with non-numeric value: exits non-zero')
  : fail('--report with non-numeric value: should be rejected, not ignored');

run(NODE, ['src/postings/archive.ts', '--pipeline', '--report=42']) === null
  ? pass('--report with --pipeline: rejected (report keys one posting)')
  : fail('--report with --pipeline: should exit non-zero');

// live render: gated behind Playwright executable availability
let hasBrowser = false;
try {
  const { chromium } = await import('playwright');
  hasBrowser = existsSync(chromium.executablePath());
} catch { /* playwright not installed */ }

const runLiveArchive = process.env.SCOPE_RUN_LIVE_TESTS === '1';
if (!runLiveArchive) {
  warn('archive render skipped — live network smoke requires SCOPE_RUN_LIVE_TESTS=1');
} else if (!hasBrowser) {
  warn('archive render skipped — no Playwright browser in env');
} else {
  let liveJobUrl = null;
  try {
    const res = await fetch('https://boards-api.greenhouse.io/v1/boards/anthropic/jobs?content=false');
    const { jobs } = await res.json();
    const candidate = jobs?.[0]?.absolute_url ?? null;
    if (candidate) {
      const u = new URL(candidate);
      const allowed = new Set(['boards.greenhouse.io', 'job-boards.greenhouse.io']);
      if (u.protocol === 'https:' && allowed.has(u.hostname)) liveJobUrl = candidate;
    }
  } catch { /* offline — degrade gracefully */ }

  if (!liveJobUrl) {
    warn('archive render skipped — Greenhouse API unreachable');
  } else {
    const JDS_DIR = join(ROOT, 'jds');
    const startedAt = Date.now();
    const archiveOut = run('node', ['src/postings/archive.ts', liveJobUrl], { timeout: 60000 });

    if (archiveOut === null) {
      fail('live archive: script exited non-zero on live URL');
    } else {
      pass('live archive: exited 0');

      const recent = existsSync(JDS_DIR)
        ? readdirSync(JDS_DIR)
            .filter(f => f.endsWith('.pdf'))
            .filter(f => statSync(join(JDS_DIR, f)).mtimeMs >= startedAt)
        : [];

      if (recent.length === 0) {
        fail('live archive: no PDF written to jds/ during test run');
      } else {
        const pdf = join(JDS_DIR, recent[0]);
        const { size } = statSync(pdf);
        size > 50 * 1024
          ? pass(`live archive: PDF has real content (${(size / 1024).toFixed(0)} KB)`)
          : fail(`live archive: PDF suspiciously small — likely empty page (${size} bytes)`);
        unlinkSync(pdf);
      }
    }
  }
}

// ── 11b. TITLE FILTER — acronym word boundaries ──────────────────
console.log('\n11b. Title filter — acronym word boundaries');
try {
  const { buildTitleFilter, compileKeyword, matchedTitleKeywords } = await import(pathToFileURL(join(ROOT, 'src/scan/legacy-scan.ts')).href);

  // Short all-letter acronyms match on WORD BOUNDARIES, not as substrings.
  const cooFilter = buildTitleFilter({ positive: ['coo'] });
  if (cooFilter('Chief Operating Officer (COO)') === true) pass('"COO" positive matches the standalone token in a title');
  else fail('"COO" should match a title containing the standalone token COO');
  if (cooFilter('Sales Coordinator') === false) pass('"COO" positive does NOT match "Coordinator" (no mid-word match)');
  else fail('"COO" must not match "Coordinator"');

  // An acronym used as a NEGATIVE keyword must not knock out an unrelated word.
  const negFilter = buildTitleFilter({ positive: [], negative: ['coo'] });
  if (negFilter('Marketing Coordinator') === true) pass('negative "COO" does not reject "Coordinator"');
  else fail('negative "COO" wrongly rejected "Coordinator"');
  if (negFilter('Group COO') === false) pass('negative "COO" still rejects a standalone "COO" title');
  else fail('negative "COO" should reject "Group COO"');

  // Multi-word phrases and non-letter keywords keep permissive substring matching.
  const phraseFilter = buildTitleFilter({ positive: ['head of'] });
  if (phraseFilter('Head of Finance & Strategy') === true) pass('multi-word "head of" still matches by substring');
  else fail('"head of" should substring-match "Head of Finance & Strategy"');

  // compileKeyword is exported and directly testable.
  if (compileKeyword('cfo')('group cfo, emea') === true && compileKeyword('cfo')('cfom') === false) {
    pass('compileKeyword("cfo") is word-boundary anchored');
  } else {
    fail('compileKeyword("cfo") boundary behavior wrong');
  }

  // ── AND-groups (#2544) ───────────────────────────────────────────
  // A positive entry containing " + " requires EVERY term, in any order. The
  // substring-only list could only express exact spellings, so every variant
  // it did not literally contain was dropped with no warning.
  const andFilter = buildTitleFilter({ positive: ['director + engineering', 'vp + engineering'] });
  const shouldMatch = [
    'Director - Software Engineering',        // hyphen, not comma
    'Director Engineering (Mobile Platform)', // no separator at all
    'Senior Director, Platform Engineering',  // domain word in between
    'Director of Engineering',                // the literal spelling still works
    'VP, Software Engineering',
  ];
  const missed = shouldMatch.filter((t) => andFilter(t) !== true);
  if (missed.length === 0) pass('an AND-group matches every separator and word-order variant (#2544)');
  else fail(`AND-group missed: ${JSON.stringify(missed)}`);
  if (andFilter('Director of Sales') === false && andFilter('Software Engineer') === false) {
    pass('an AND-group still requires ALL its terms — one term alone is not enough');
  } else {
    fail('AND-group matched a title carrying only one of its terms');
  }

  // The separator needs surrounding whitespace. A bare split on "+" would turn
  // the ordinary keyword "C++" into "c", which matches nearly every title —
  // trading a silent drop for a silent flood.
  const plusFilter = buildTitleFilter({ positive: ['c++'] });
  if (plusFilter('C++ Developer') === true && plusFilter('Marketing Manager') === false) {
    pass('"C++" stays a literal keyword — " + " is the group separator, not "+"');
  } else {
    fail('"C++" must not be split into an AND-group');
  }

  // Short terms inside a group keep compileKeyword's word-boundary rule.
  const vpGroup = buildTitleFilter({ positive: ['vp + engineering'] });
  if (vpGroup('VP, Engineering') === true && vpGroup('Revamp Engineering Process') === false) {
    pass('a short term inside a group is still word-boundary anchored');
  } else {
    fail('short term inside an AND-group lost its word boundary');
  }

  // Existing configs are untouched: no " + " means the old behaviour exactly.
  const legacy = buildTitleFilter({ positive: ['engineering manager'], negative: ['intern'] });
  if (legacy('Engineering Manager, Payments') === true
      && legacy('Engineering Manager Intern') === false
      && legacy('Manager, Engineering') === false) {
    pass('an entry without " + " keeps exact substring behaviour (backward compatible)');
  } else {
    fail('a plain keyword changed behaviour — the change is not backward compatible');
  }

  // matchedTitleKeywords reports the group as written, so content_filter
  // by_title_keyword overrides keep working against the same config strings.
  const kw = matchedTitleKeywords('Senior Director, Platform Engineering', { positive: ['director + engineering'] });
  if (JSON.stringify(kw) === JSON.stringify(['director + engineering'])) {
    pass('matchedTitleKeywords reports an AND-group by its raw config string');
  } else {
    fail(`matchedTitleKeywords returned ${JSON.stringify(kw)}`);
  }

  // Groups are positive-side only: on the negative side an entry is a veto, and
  // " + " must stay literal there rather than silently becoming "reject when
  // both appear" — which would veto far more than the user wrote.
  const negGroup = buildTitleFilter({ positive: [], negative: ['foo + bar'] });
  if (negGroup('Foo Bar Engineer') === true && negGroup('Widget foo + bar Lead') === false) {
    pass('" + " in a negative entry stays a literal keyword, not an AND-group');
  } else {
    fail('a negative entry containing " + " was parsed as a group');
  }

  // A malformed title_filter (null / numeric / empty entries) must not crash.
  const messyFilter = buildTitleFilter({ positive: ['cfo', null, 123, '', 'head of'] });
  if (messyFilter('Group CFO') === true && messyFilter('Marketing Coordinator') === false) {
    pass('buildTitleFilter ignores non-string/empty keyword entries without crashing');
  } else {
    fail('buildTitleFilter should ignore non-string/empty keyword entries');
  }

  // Whitespace-only keywords must be trimmed away, not compiled into matchers.
  // A bare-spaces negative keyword would otherwise reject any title containing
  // a run of spaces (e.g. "   " matches "Senior   Engineer" via includes()).
  const wsNegFilter = buildTitleFilter({ positive: [], negative: ['   '] });
  if (wsNegFilter('Senior   Engineer') === true) {
    pass('buildTitleFilter drops whitespace-only keywords instead of matching on spaces');
  } else {
    fail('buildTitleFilter should drop whitespace-only keywords');
  }
} catch (e) {
  fail(`title filter acronym tests crashed: ${e.message}`);
}
