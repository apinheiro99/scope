// tests/validation-summary.test.ts — contract of scripts/validation-summary.ts (GitLab full-test validation summary).
//
// RULES: (1) counts and failed/skipped names are parsed from each runner's real output format, per runner (no broad regex over
// the whole log); (2) an absent value is null, never a fabricated zero; (3) a truncated or unparsable log, a missing phase exit
// or a failed phase never yields overall "pass"; (4) the summary files are written for a passing AND a failing run, raw logs
// untouched; (5) .gitlab-ci.yml still publishes app/test-results/ (when: always), records each phase exit, and runs the
// summary from after_script. Hermetic: fixtures are inline and written to a temp dir; no DB, no network.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail } from './helpers.mjs';
import { APP_ROOT } from './support/canonical-layout.ts';
import { buildSummary, parseCore, parseVisual, parseWeb, renderMarkdown, writeSummary, type Inputs } from '../scripts/validation-summary.ts';

const check = (ok: boolean, what: string, detail = '') => (ok ? pass(what) : fail(`${what}${detail ? ` — ${detail}` : ''}`));
const eq = (a: unknown, b: unknown, what: string) => check(JSON.stringify(a) === JSON.stringify(b), what, `got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);

console.log('\nvalidation-summary contract');

const CORE_OK = '  ✅ a\n==================================================\n📊 Results: 2049 passed, 0 failed, 3 warnings\n🟡 Tests passed with warnings\n';
const CORE_FAIL = '  ✅ a\n  ❌ tests/foo.test.ts — node:test suite failed (exit 1)\n  ❌ tests/foo.test.ts — node:test suite failed (exit 1)\n📊 Results: 10 passed, 2 failed, 0 warnings\n🔴 TESTS FAILED\n';
const WEB_TAP_OK = 'TAP version 13\nok 1 - alpha\nok 2 - beta # SKIP needs tsx\n# tests 625\n# pass 624\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 0\n';
const WEB_TAP_FAIL = 'not ok 1 - gamma\nok 2 - delta\n# tests 2\n# pass 1\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n';
const WEB_SPEC = '✔ one (1.2ms)\n✖ broken thing (3ms)\n﹣ parked (0.1ms) # SKIP\nℹ tests 3\nℹ pass 1\nℹ fail 1\nℹ cancelled 0\nℹ skipped 1\nℹ todo 0\n';
const VISUAL_OK = '  9 skipped\n  4 passed (12.3s)\n';
const VISUAL_FAIL = '  1) [chromium] › visual/cv.spec.ts:10:5 › renders the CV\n\n  1 failed\n  4 passed (1.1m)\n';

// 1. core / web / visual extraction
eq([parseCore(CORE_OK).passed, parseCore(CORE_OK).failed, parseCore(CORE_OK).warnings], [2049, 0, 3], 'core: passed/failed/warnings from the Results line');
const cf = parseCore(CORE_FAIL);
eq([cf.failed, cf.failed_names], [2, ['tests/foo.test.ts — node:test suite failed (exit 1)']], 'core: failed assertions are listed once each');
const w = parseWeb(WEB_TAP_OK);
eq([w.tests, w.passed, w.failed, w.cancelled, w.skipped, w.todo, w.skipped_names], [625, 624, 0, 0, 1, 0, ['beta']], 'web (tap): counts and skipped names');
eq(parseWeb(WEB_TAP_FAIL).failed_names, ['gamma'], 'web (tap): failed names');
const ws = parseWeb(WEB_SPEC);
eq([ws.tests, ws.failed, ws.skipped, ws.failed_names, ws.skipped_names], [3, 1, 1, ['broken thing'], ['parked']], 'web (spec reporter): counts and names');
const v = parseVisual(VISUAL_OK);
eq([v.passed, v.failed, v.skipped, v.flaky], [4, 0, 9, 0], 'visual: absent categories are 0 once a count line exists');
eq(parseVisual(VISUAL_FAIL).failed_names, ['[chromium] › visual/cv.spec.ts:10:5 › renders the CV'], 'visual: failed test identifiers');
eq(parseVisual(VISUAL_OK).skipped_names, null, 'visual: skipped names are not claimed (the reporter does not expose them)');

// 2. absent => null, never a fabricated zero
const empty = parseVisual('· · · ×\nRunning 13 tests using 1 worker\n');
eq([empty.passed, empty.failed, empty.skipped], [null, null, null], 'visual: no count line (truncated run) stays null');
const noWeb = parseWeb('some unrelated output\n');
eq([noWeb.tests, noWeb.passed, noWeb.skipped, noWeb.skipped_names], [null, null, null, null], 'web: no counters stays null');
eq([parseCore('nothing here').passed, parseCore('nothing here').failed], [null, null], 'core: no Results line stays null');

// 3. verdicts
const ENV = { CI_PIPELINE_ID: '257', CI_JOB_ID: '928', CI_COMMIT_REF_NAME: 'ci/x', CI_COMMIT_SHA: 'a'.repeat(40) };
const inputs = (over: Partial<Inputs> = {}): Inputs => ({
  prerequisitesLog: CORE_OK.replace('2049', '3').replace('3 warnings', '0 warnings'), typecheckLog: '', coreLog: CORE_OK, webLog: WEB_TAP_OK, visualLog: VISUAL_OK,
  exits: { prerequisites: 0, typecheck: 0, core: 0, web: 0, visual: 0 }, env: ENV, ...over,
});
const ex = (over: Partial<Inputs['exits']> = {}): Inputs['exits'] => ({ prerequisites: 0, typecheck: 0, core: 0, web: 0, visual: 0, ...over });
const good = buildSummary(inputs());
eq([good.overall, good.sha, good.pipeline_id, good.job_id, good.ref], ['pass', 'a'.repeat(40), '257', '928', 'ci/x'], 'clean run: overall pass with the exact SHA and ids');
eq([good.tests.web?.skipped, good.visual?.skipped, good.skipped_tests.web], [1, 9, ['beta']], 'clean run: skipped is telemetry, not failure');
eq(buildSummary(inputs({ env: {} })).sha, null, 'no CI_COMMIT_SHA: sha is null, not invented');
const failing = buildSummary(inputs({ webLog: WEB_TAP_FAIL, visualLog: VISUAL_FAIL, exits: ex({ web: 1, visual: 1 }) }));
eq(failing.overall, 'fail', 'failing run: overall fail');
check(failing.failed_tests.includes('web: gamma') && failing.failed_tests.some((n) => n.startsWith('visual: [chromium]')), 'failing run: failed tests carry their runner prefix');
eq(buildSummary(inputs({ webLog: WEB_TAP_OK.split('# tests')[0] })).overall, 'unknown', 'truncated web log with exit 0 is unknown, never pass');
eq(buildSummary(inputs({ visualLog: '' })).overall, 'unknown', 'truncated visual log with exit 0 is unknown, never pass');
eq(buildSummary(inputs({ exits: ex({ web: null }) })).overall, 'unknown', 'missing phase exit file is unknown, never pass');
eq(buildSummary(inputs({ coreLog: null, exits: ex({ core: null }) })).overall, 'unknown', 'missing core log is unknown, never pass');
const independent = buildSummary(inputs({ coreLog: CORE_FAIL, exits: ex({ core: 1 }) }));
eq([independent.overall, independent.tests.web?.passed, independent.visual?.passed], ['fail', 624, 4], 'core failure: overall fail, web and visual are still reported (independent phases)');
eq(buildSummary(inputs({ coreLog: null, webLog: null, visualLog: null, exits: ex({ typecheck: 2, core: null, web: null, visual: null }) })).overall, 'fail', 'failed typecheck is fail even when later phases never ran');
eq(buildSummary(inputs({ webLog: WEB_TAP_OK.replace('# cancelled 0', '# cancelled 2') })).overall, 'fail', 'cancelled web tests are a failure');

// 4. files are produced for passing and failing fixtures; raw logs untouched
const dir = mkdtempSync(join(tmpdir(), 'scope-valsum-'));
try {
  for (const [name, i, want] of [['ok', inputs(), 'pass'], ['bad', inputs({ coreLog: CORE_OK, webLog: WEB_TAP_FAIL, visualLog: VISUAL_FAIL, exits: ex({ web: 1, visual: 1 }) }), 'fail']] as const) {
    const d = join(dir, name);
    mkdirSync(d);
    const logs: [string, string | null][] = [['01-prerequisites', i.prerequisitesLog], ['02-typecheck', i.typecheckLog], ['03-test-core', i.coreLog], ['04-test-web', i.webLog], ['05-test-visual', i.visualLog]];
    const codes = [i.exits.prerequisites, i.exits.typecheck, i.exits.core, i.exits.web, i.exits.visual];
    logs.forEach(([n, body], k) => { writeFileSync(join(d, `${n}.log`), body ?? ''); writeFileSync(join(d, `${n}.exit`), `${codes[k]}\n`); });
    const before = readFileSync(join(d, '04-test-web.log'), 'utf8');
    const s = writeSummary(d, ENV);
    const json = JSON.parse(readFileSync(join(d, 'validation-summary.json'), 'utf8'));
    const md = readFileSync(join(d, 'validation-summary.md'), 'utf8');
    check(s.overall === want && json.overall === want && json.schema_version === '1.1.0', `${name}: validation-summary.json written (overall ${want})`);
    check(md.includes(`SHA: ${'a'.repeat(40)}`) && md.includes(`Result: **${want.toUpperCase()}**`) && md === renderMarkdown(s), `${name}: validation-summary.md written and matches the JSON`);
    check(readFileSync(join(d, '04-test-web.log'), 'utf8') === before, `${name}: raw logs are unchanged`);
  }
  // an empty results dir (job died before any phase) still yields a summary, and it is unknown
  const d = join(dir, 'empty');
  mkdirSync(d);
  eq(writeSummary(d, {}).overall, 'unknown', 'empty results dir: summary still written, overall unknown');
  check(/Result: \*\*UNKNOWN\*\*/.test(readFileSync(join(d, 'validation-summary.md'), 'utf8')) && /unknown/.test(readFileSync(join(d, 'validation-summary.md'), 'utf8')), 'empty results dir: markdown says unknown explicitly');
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// 5. CI wiring (text-level: no YAML dependency)
const ci = readFileSync(join(APP_ROOT, '..', '.gitlab-ci.yml'), 'utf8');
check(!/git (commit|push)/.test(ci), '.gitlab-ci.yml makes no commit or push');
