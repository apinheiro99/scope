// scripts/validation-summary.ts — compact, structured summary of one GitLab `full-test` run.
//
// Reads the raw evidence the job already writes to app/test-results/ (NN-<phase>.log plus NN-<phase>.exit) and writes
// validation-summary.json and validation-summary.md next to it, so a reviewer reads one small file instead of mining the logs.
// CI evidence only: it never writes outside the results directory, never commits, and is not workflow authority.
//
// Rules: nothing is fabricated (an absent value is null); a truncated or unparsable log never turns into a pass
// (overall is "pass" only when every phase exited 0 AND every section was fully parsed); the raw logs are left untouched.
//
// Usage (from app/): node scripts/validation-summary.ts [results-dir]      (CI_* variables are read from the environment)
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SCHEMA_VERSION = '1.1.0';
/** Names listed per section are capped so the summary stays small; `*_truncated` says when the cap bit. */
export const MAX_NAMES = 100;

export type Status = 'pass' | 'fail' | 'unknown' | 'not_run';
export type Count = number | null;

export interface Names { names: string[] | null; truncated: boolean }
export interface CoreCounts { passed: Count; failed: Count; warnings: Count; failed_names: string[]; failed_names_truncated: boolean }
export interface WebCounts {
  tests: Count; passed: Count; failed: Count; cancelled: Count; skipped: Count; todo: Count;
  failed_names: string[]; failed_names_truncated: boolean; skipped_names: string[] | null; skipped_names_truncated: boolean;
}
export interface VisualCounts {
  passed: Count; failed: Count; skipped: Count; flaky: Count; did_not_run: Count; interrupted: Count;
  failed_names: string[]; failed_names_truncated: boolean; skipped_names: null;
}

const num = (m: RegExpMatchArray | null): Count => (m ? Number(m[1]) : null);
const cap = (all: string[]): { names: string[]; truncated: boolean } => ({ names: all.slice(0, MAX_NAMES), truncated: all.length > MAX_NAMES });
const uniq = (xs: string[]): string[] => [...new Set(xs)];

/** `run-suites` / `finish()` summary: "📊 Results: N passed, M failed, W warnings". Failed assertions are "  ❌ <message>". */
export function parseCore(text: string): CoreCounts {
  const m = text.match(/Results: (\d+) passed, (\d+) failed, (\d+) warnings/);
  const failedNames = cap(uniq([...text.matchAll(/^\s*❌ (.+)$/gm)].map((x) => x[1].trim())));
  return {
    passed: m ? Number(m[1]) : null, failed: m ? Number(m[2]) : null, warnings: m ? Number(m[3]) : null,
    failed_names: failedNames.names, failed_names_truncated: failedNames.truncated,
  };
}

/**
 * node:test output. Both reporters end with the same counters: tap prints "# tests 625", spec prints "ℹ tests 625".
 * Names come from tap ("not ok N - name", "ok N - name # SKIP") and from spec ("✖ name", "﹣ name"); names are only
 * reported when the log shows either reporter's per-test lines, otherwise null.
 */
export function parseWeb(text: string): WebCounts {
  const c = (k: string): Count => num(text.match(new RegExp(`^(?:#|ℹ) ${k} (\\d+)\\s*$`, 'm')));
  const tap = /^\s*(?:not )?ok \d+ - /m.test(text);
  const spec = /^\s*[✔✖﹣] /mu.test(text);
  const failed = uniq([
    ...[...text.matchAll(/^\s*not ok \d+ - (.+?)(?: # .*)?$/gm)].map((x) => x[1]),
    ...[...text.matchAll(/^\s*✖ (.+?)(?: \([\d.]+ms\))?$/gmu)].map((x) => x[1]),
  ].map((s) => s.trim()).filter((s) => s !== 'failing tests:'));
  const skipped = uniq([
    ...[...text.matchAll(/^\s*(?:not )?ok \d+ - (.+?) # SKIP\b.*$/gim)].map((x) => x[1]),
    ...[...text.matchAll(/^\s*﹣ (.+)$/gmu)].map((x) => x[1].replace(/ # SKIP\b.*$/, '').replace(/ \([\d.]+ms\)$/, '')),
  ].map((s) => s.trim()));
  const f = cap(failed);
  const s = cap(skipped);
  return {
    tests: c('tests'), passed: c('pass'), failed: c('fail'), cancelled: c('cancelled'), skipped: c('skipped'), todo: c('todo'),
    failed_names: f.names, failed_names_truncated: f.truncated,
    skipped_names: tap || spec ? s.names : null, skipped_names_truncated: s.truncated,
  };
}

/**
 * Playwright's final lines ("13 passed (1.2m)", "2 failed", "9 skipped", "1 flaky", "3 did not run") list only the non-zero
 * categories. So once ANY count line is present, an absent category is a real zero; with no count line at all (a truncated
 * run, "No tests found") every value stays null. The reporter does not expose skipped test names reliably: null.
 */
export function parseVisual(text: string): VisualCounts {
  const line = (label: string): Count => num(text.match(new RegExp(`^\\s*(\\d+) ${label}\\b`, 'm')));
  const found = { passed: line('passed'), failed: line('failed'), skipped: line('skipped'), flaky: line('flaky'), did_not_run: line('did not run'), interrupted: line('interrupted') };
  const any = Object.values(found).some((v) => v !== null);
  const z = (v: Count): Count => (any ? (v ?? 0) : null);
  const failed = cap(uniq([...text.matchAll(/^\s*\d+\) (\[.+?\] › .+)$/gm)].map((x) => x[1].trim())));
  return {
    passed: z(found.passed), failed: z(found.failed), skipped: z(found.skipped), flaky: z(found.flaky),
    did_not_run: z(found.did_not_run), interrupted: z(found.interrupted),
    failed_names: failed.names, failed_names_truncated: failed.truncated, skipped_names: null,
  };
}

export interface Phase { status: Status; exit_code: Count; source: string; log_found: boolean }

export interface Inputs {
  prerequisitesLog: string | null; typecheckLog: string | null; coreLog: string | null; webLog: string | null; visualLog: string | null;
  exits: { prerequisites: Count; typecheck: Count; core: Count; web: Count; visual: Count };
  env: Record<string, string | undefined>;
}

const phaseStatus = (exit: Count): Status => (exit === null ? 'not_run' : exit === 0 ? 'pass' : 'fail');

export function buildSummary(i: Inputs) {
  const prereqCounts = i.prerequisitesLog === null ? null : parseCore(i.prerequisitesLog);
  // Core, web and visual run as independent CI phases (each with its own log and exit file), so each log is parsed on its own.
  const core = i.coreLog === null ? null : parseCore(i.coreLog);
  const web = i.webLog === null ? null : parseWeb(i.webLog);
  const visual = i.visualLog === null ? null : parseVisual(i.visualLog);

  const phases = {
    prerequisites: { status: phaseStatus(i.exits.prerequisites), exit_code: i.exits.prerequisites, source: 'app/test-results/01-prerequisites.log', log_found: i.prerequisitesLog !== null },
    typecheck: { status: phaseStatus(i.exits.typecheck), exit_code: i.exits.typecheck, source: 'app/test-results/02-typecheck.log', log_found: i.typecheckLog !== null },
    test_core: { status: phaseStatus(i.exits.core), exit_code: i.exits.core, source: 'app/test-results/03-test-core.log', log_found: i.coreLog !== null },
    test_web: { status: phaseStatus(i.exits.web), exit_code: i.exits.web, source: 'app/test-results/04-test-web.log', log_found: i.webLog !== null },
    test_visual: { status: phaseStatus(i.exits.visual), exit_code: i.exits.visual, source: 'app/test-results/05-test-visual.log', log_found: i.visualLog !== null },
  };

  const failedNames = [
    ...(prereqCounts?.failed_names ?? []).map((n) => `prerequisites: ${n}`),
    ...(core?.failed_names ?? []).map((n) => `core: ${n}`),
    ...(web?.failed_names ?? []).map((n) => `web: ${n}`),
    ...(visual?.failed_names ?? []).map((n) => `visual: ${n}`),
  ];

  // A section is "complete" only when the numbers a verdict needs were actually read.
  const complete = {
    prerequisites: prereqCounts !== null && prereqCounts.failed !== null,
    core: core !== null && core.failed !== null,
    web: web !== null && web.tests !== null && web.passed !== null && web.failed !== null && web.cancelled !== null,
    visual: visual !== null && visual.passed !== null,
  };
  const anyFailed =
    Object.values(phases).some((p) => p.status === 'fail') ||
    (prereqCounts?.failed ?? 0) > 0 || (core?.failed ?? 0) > 0 ||
    (web?.failed ?? 0) > 0 || (web?.cancelled ?? 0) > 0 || (visual?.failed ?? 0) > 0 || (visual?.interrupted ?? 0) > 0;
  const allPhasesPassed = Object.values(phases).every((p) => p.status === 'pass');
  const overall: 'pass' | 'fail' | 'unknown' = anyFailed ? 'fail' : allPhasesPassed && Object.values(complete).every(Boolean) ? 'pass' : 'unknown';

  const notes: string[] = [];
  if (overall === 'unknown') notes.push('Verdict unknown: a phase did not report a clean exit or a section could not be fully parsed; open the raw logs.');
  if (visual && visual.passed !== null) notes.push('Visual counts: Playwright omits zero categories, so an absent category is reported as 0 once a count line exists.');

  return {
    schema_version: SCHEMA_VERSION,
    pipeline_id: i.env.CI_PIPELINE_ID ?? null,
    job_id: i.env.CI_JOB_ID ?? null,
    ref: i.env.CI_COMMIT_REF_NAME ?? null,
    sha: i.env.CI_COMMIT_SHA ?? null,
    overall,
    prerequisites: { ...phases.prerequisites, ...(prereqCounts ? { passed: prereqCounts.passed, failed: prereqCounts.failed, warnings: prereqCounts.warnings } : { passed: null, failed: null, warnings: null }) },
    typecheck: phases.typecheck,
    test_core: phases.test_core,
    test_web: phases.test_web,
    test_visual: phases.test_visual,
    tests: {
      core: core ? { passed: core.passed, failed: core.failed, warnings: core.warnings, skipped: null, todo: null } : null,
      web: web ? { tests: web.tests, passed: web.passed, failed: web.failed, cancelled: web.cancelled, skipped: web.skipped, todo: web.todo } : null,
    },
    visual: visual ? { passed: visual.passed, failed: visual.failed, skipped: visual.skipped, flaky: visual.flaky, did_not_run: visual.did_not_run, interrupted: visual.interrupted } : null,
    failed_tests: failedNames.slice(0, MAX_NAMES),
    failed_tests_truncated: failedNames.length > MAX_NAMES || [prereqCounts, core, web, visual].some((s) => s?.failed_names_truncated),
    skipped_tests: { web: web?.skipped_names ?? null, web_truncated: web?.skipped_names_truncated ?? false, core: null, visual: null },
    notes,
    sources: [phases.prerequisites.source, phases.typecheck.source, phases.test_core.source, phases.test_web.source, phases.test_visual.source],
  };
}
export type Summary = ReturnType<typeof buildSummary>;

const show = (v: Count | string | null): string => (v === null ? 'unknown' : String(v));
const label = (s: string): string => s.toUpperCase().replace('_', ' ');

export function renderMarkdown(s: Summary): string {
  const t = s.tests;
  const lines = [
    '# Validation Summary',
    '',
    `- SHA: ${show(s.sha)}`,
    `- Ref: ${show(s.ref)}`,
    `- Pipeline: ${show(s.pipeline_id)}`,
    `- Job: ${show(s.job_id)}`,
    `- Result: **${label(s.overall)}**`,
    '',
    `- Prerequisites: ${label(s.prerequisites.status)} (${show(s.prerequisites.passed)} passed, ${show(s.prerequisites.failed)} failed, ${show(s.prerequisites.warnings)} warnings)`,
    `- Typecheck: ${label(s.typecheck.status)}`,
    `- test:core exit: ${label(s.test_core.status)}`,
    `- test:web exit: ${label(s.test_web.status)}`,
    `- test:visual exit: ${label(s.test_visual.status)}`,
    `- Core: ${t.core ? `${show(t.core.passed)} passed, ${show(t.core.failed)} failed, ${show(t.core.warnings)} warnings` : 'unknown (section not found in log)'}`,
    `- Web: ${t.web ? `${show(t.web.passed)} passed, ${show(t.web.failed)} failed, ${show(t.web.skipped)} skipped, ${show(t.web.todo)} todo, ${show(t.web.cancelled)} cancelled (${show(t.web.tests)} tests)` : 'unknown (section not found in log)'}`,
    `- Visual: ${s.visual ? `${show(s.visual.passed)} passed, ${show(s.visual.failed)} failed, ${show(s.visual.skipped)} skipped, ${show(s.visual.flaky)} flaky, ${show(s.visual.did_not_run)} did not run` : 'unknown (section not found in log)'}`,
    '',
    s.failed_tests.length ? `Failed tests${s.failed_tests_truncated ? ` (first ${MAX_NAMES})` : ''}:` : 'Failed tests: none listed',
    ...s.failed_tests.map((n) => `- ${n}`),
    '',
    s.skipped_tests.web === null
      ? 'Skipped tests: names not exposed by the runner output (see counts and sources).'
      : s.skipped_tests.web.length
        ? `Skipped web tests${s.skipped_tests.web_truncated ? ` (first ${MAX_NAMES})` : ''}:`
        : 'Skipped web tests: none listed',
    ...(s.skipped_tests.web ?? []).map((n) => `- ${n}`),
    ...(s.notes.length ? ['', 'Notes:', ...s.notes.map((n) => `- ${n}`)] : []),
    '',
    `Sources: ${s.sources.join(', ')}`,
    '',
  ];
  return lines.join('\n');
}

const readText = (p: string): string | null => (existsSync(p) ? readFileSync(p, 'utf8') : null);
/** The `.exit` file holds one integer written by the CI phase wrapper; anything else is "unknown", never 0. */
const readExit = (p: string): Count => {
  const raw = readText(p);
  return raw !== null && /^\s*\d+\s*$/.test(raw) ? Number(raw.trim()) : null;
};

export function readInputs(dir: string, env: Record<string, string | undefined>): Inputs {
  const f = (name: string) => join(dir, name);
  return {
    prerequisitesLog: readText(f('01-prerequisites.log')), typecheckLog: readText(f('02-typecheck.log')), coreLog: readText(f('03-test-core.log')), webLog: readText(f('04-test-web.log')), visualLog: readText(f('05-test-visual.log')),
    exits: { prerequisites: readExit(f('01-prerequisites.exit')), typecheck: readExit(f('02-typecheck.exit')), core: readExit(f('03-test-core.exit')), web: readExit(f('04-test-web.exit')), visual: readExit(f('05-test-visual.exit')) },
    env,
  };
}

/** Writes both files (temp + rename, so a reader never sees a half-written one). Raw logs are never modified. */
export function writeSummary(dir: string, env: Record<string, string | undefined> = process.env): Summary {
  mkdirSync(dir, { recursive: true });
  const summary = buildSummary(readInputs(dir, env));
  const put = (name: string, body: string) => { const tmp = join(dir, `.${name}.tmp`); writeFileSync(tmp, body); renameSync(tmp, join(dir, name)); };
  put('validation-summary.json', `${JSON.stringify(summary, null, 2)}\n`);
  put('validation-summary.md', renderMarkdown(summary));
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const dir = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'test-results'));
  const s = writeSummary(dir);
  console.log(`validation-summary: ${s.overall} (sha ${s.sha ?? 'unknown'}) -> ${join(dir, 'validation-summary.json')}`);
}
