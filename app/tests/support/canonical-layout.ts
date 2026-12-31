// tests/support/canonical-layout.ts — the canonical test-layout contract (Taiga Story #434, Issue #433).
//
// One source of truth for WHERE a product test may live and WHICH runner finds it. Two consumers read it:
//   - tests/run-suites.ts          uses CORE_EXCLUDED_DIRS to decide what it imports in-process
//   - tests/architecture/test-layout.test.ts  uses everything to fail on a test left outside the architecture
// Nothing here lists test files by name: placement is structural (directory + naming convention).
import { readdirSync, existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { join, relative, sep, basename, dirname } from 'node:path';

/** App root (the directory that owns package.json). */
export const APP_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const TESTS_DIR = join(APP_ROOT, 'tests');

export type RunnerKind = 'run-suites' | 'standalone-wrapper' | 'dedicated' | 'web' | 'playwright' | 'none';

export interface Category {
  /** Directory under tests/ ('' = the files directly under tests/). */
  dir: string;
  /** Why the category exists (operational difference, not taxonomy). */
  purpose: string;
  runner: RunnerKind;
  /** The npm script that runs it. */
  command: string;
  /** Accepted suite file names. A test-looking file in this dir that does not match is a violation. */
  suite: RegExp | null;
}

const CORE_SUITE = /\.test\.(mjs|ts)$/;

/** Every directory directly under tests/. Adding one is a deliberate edit of this contract. */
export const CATEGORIES: Category[] = [
  { dir: '', purpose: 'core: scripts, stores, pipeline, CLI contracts', runner: 'run-suites', command: 'npm run test:core', suite: CORE_SUITE },
  { dir: 'providers', purpose: 'one suite per scanner provider (+ shared provider helpers)', runner: 'run-suites', command: 'npm run test:core -- --only providers/', suite: CORE_SUITE },
  { dir: 'gmail', purpose: 'Gmail intake, failure classes, fault injection', runner: 'run-suites', command: 'npm run test:gmail', suite: CORE_SUITE },
  { dir: 'resume-match', purpose: 'resume/posting match: matcher, migration, resumes API', runner: 'run-suites', command: 'npm run test:core -- --only resume-match/', suite: CORE_SUITE },
  { dir: 'adapter-families', purpose: 'adapter engines (json-api, rss-feed, html-listing) and their recipes', runner: 'run-suites', command: 'npm run test:core -- --only adapter-families/', suite: CORE_SUITE },
  { dir: 'architecture', purpose: 'architectural guardrails that scan the repository itself', runner: 'run-suites', command: 'npm run test:arch', suite: CORE_SUITE },
  { dir: 'prerequisites', purpose: 'external CI/runtime prerequisites (browser, PDF tools, fonts)', runner: 'dedicated', command: 'npm run test:prerequisites', suite: CORE_SUITE },
  { dir: 'browser', purpose: 'browser-dependent functional integration tests outside visual regression', runner: 'dedicated', command: 'npm run test:browser', suite: CORE_SUITE },
  { dir: 'standalone', purpose: 'scripts-as-tests that own their exit code; run in a sandbox copy by the wrapper', runner: 'standalone-wrapper', command: 'npm run test:core -- --only root-script-execution', suite: /\.test\.ts$/ },
  { dir: 'web', purpose: 'web app: lib, source-contracts, ui-architecture (node:test, own runner)', runner: 'web', command: 'npm run test:web', suite: /\.test\.(mjs|ts)$/ },
  { dir: 'visual', purpose: 'Playwright visual regression', runner: 'playwright', command: 'npm run test:visual', suite: /\.spec\.(mjs|ts)$/ },
  { dir: 'staging', purpose: 'browser journeys against a test-owned built stack, or the release in staging', runner: 'playwright', command: 'npm run test:e2e', suite: /\.spec\.(mjs|ts)$/ },
  { dir: 'support', purpose: 'shared helpers for suites; never executed', runner: 'none', command: '-', suite: null },
  { dir: 'fixtures', purpose: 'data consumed by suites; never executed', runner: 'none', command: '-', suite: null },
];

/** Subtrees run-suites must NOT import in-process (each has its own runner, or is not executable). */
export const CORE_EXCLUDED_DIRS: string[] = CATEGORIES.filter((c) => c.dir && c.runner !== 'run-suites').map((c) => c.dir);

/** Documented exceptions: test-looking files that legitimately live outside tests/. Each is verified, not trusted. */
export interface LayoutException {
  /** Glob-ish prefix relative to APP_ROOT. */
  prefix: string;
  reason: string;
  /** Evidence the exception is still real; returns an error string when the contract it relies on is gone. */
  verify: () => string | null;
}

export const EXCEPTIONS: LayoutException[] = [];

// ── what looks like a test ───────────────────────────────────────────────────────────────────────────────────
const CODE_EXT = /\.(mjs|cjs|js|ts|tsx|jsx)$/;
/** File-name conventions that mean "this is a test" regardless of where it sits. */
export function looksLikeTestFile(name: string): boolean {
  if (!CODE_EXT.test(name)) return false;
  return /\.(test|spec)\.[a-z]+$/.test(name)      // x.test.mjs, x.spec.ts
    || /[-_.]tests?\.[a-z]+$/.test(name)           // x-tests.ts, x_test.js
    || /^tests?-.+\.[a-z]+$/.test(name);           // test-salary-filter.mjs
}
/** Directory names that mean "tests live here". */
export function isTestDirName(name: string): boolean {
  return ['test', 'tests', '__tests__', 'spec', 'specs', 'e2e'].includes(name);
}

const IGNORED_DIRS = new Set([
  'node_modules', '.git', '.next', 'logs', 'output', 'data', 'test-results', 'tmp',
  '.playwright-mcp', 'dist', 'coverage', '.turbo',
]);

/** Repo-relative file list under APP_ROOT: tracked + untracked-not-ignored via git, else a bounded walk. */
export function listAppFiles(root: string = APP_ROOT): string[] {
  try {
    const out = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '--', '.'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
    const files = out.split('\n').filter(Boolean).filter((f) => existsSync(join(root, f)));
    if (files.length > 0) return files.map(norm);
  } catch { /* not a git checkout (sandbox copy) → walk */ }
  const acc: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) { if (!IGNORED_DIRS.has(e.name)) walk(join(dir, e.name)); }
      else acc.push(relative(root, join(dir, e.name)));
    }
  };
  walk(root);
  return acc.map(norm).sort();
}
const norm = (p: string) => p.split(sep).join('/');

// ── classification ───────────────────────────────────────────────────────────────────────────────────────────
export type Verdict =
  | { ok: true; category: string }
  | { ok: true; exception: string }
  | { ok: false; rule: string; detail: string };

/** Classify one app-relative test-looking file. */
export function classify(rel: string): Verdict {
  const ex = EXCEPTIONS.find((e) => rel.startsWith(e.prefix));
  if (ex) return { ok: true, exception: ex.prefix };
  if (!rel.startsWith('tests/')) {
    const where = rel.split('/')[0] === basename(rel) ? 'app root' : dirname(rel);
    return { ok: false, rule: 'outside-canonical-root', detail: `test-looking file outside tests/ (${where})` };
  }
  const parts = rel.split('/');              // ['tests', X, ...]
  const top = parts.length > 2 ? parts[1] : '';
  const cat = CATEGORIES.find((c) => c.dir === top);
  if (!cat) return { ok: false, rule: 'unknown-category', detail: `tests/${top}/ is not a declared category` };
  if (cat.suite === null) return { ok: false, rule: 'suite-in-support', detail: `${cat.dir}/ is for non-executable files, not suites` };
  if (!cat.suite.test(basename(rel))) return { ok: false, rule: 'name-not-discoverable', detail: `${basename(rel)} does not match ${cat.suite} so its runner (${cat.runner}) never finds it` };
  return { ok: true, category: cat.dir || 'core' };
}

export interface Scan {
  suites: { rel: string; verdict: Verdict }[];
  /** Directories named test/tests/__tests__/... that sit outside the canonical root. */
  strayDirs: string[];
  /** tests/ top-level directories that are not a declared category. */
  unknownDirs: string[];
}

export function scanLayout(files: string[] = listAppFiles()): Scan {
  const suites = files.filter((f) => looksLikeTestFile(basename(f))).map((rel) => ({ rel, verdict: classify(rel) }));
  const strayDirs = new Set<string>();
  const unknownDirs = new Set<string>();
  for (const f of files) {
    const parts = f.split('/');
    for (let i = 0; i < parts.length - 1; i++) {
      if (!isTestDirName(parts[i])) continue;
      const dirRel = parts.slice(0, i + 1).join('/');
      if (dirRel === 'tests') continue;
      if (EXCEPTIONS.some((e) => (dirRel + '/').startsWith(e.prefix) || e.prefix.startsWith(dirRel + '/'))) continue;
      // a nested directory literally called test/tests inside the canonical root is also ambiguous
      strayDirs.add(dirRel);
    }
    if (parts[0] === 'tests' && parts.length > 2 && !CATEGORIES.some((c) => c.dir === parts[1])) unknownDirs.add(`tests/${parts[1]}`);
  }
  return { suites, strayDirs: [...strayDirs].sort(), unknownDirs: [...unknownDirs].sort() };
}


// ── structural discovery for the categories that are not run by run-suites itself ───────────────────────────
/** App-relative paths of every standalone suite (tests/standalone/**\/*.test.ts), sorted. */
export function standaloneSuites(root: string = APP_ROOT): string[] {
  const dir = join(root, 'tests', 'standalone');
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.isDirectory()) walk(join(d, e.name));
      else if (/\.test\.ts$/.test(e.name)) out.push(relative(root, join(d, e.name)).split(sep).join('/'));
    }
  };
  walk(dir);
  return out;
}

/** A suite may declare its own time budget in its first lines: `// test-timeout-ms: 180000`. */
export function declaredTimeoutMs(rel: string, root: string = APP_ROOT): number | null {
  const head = readFileSync(join(root, rel), 'utf8').split('\n').slice(0, 40).join('\n');
  const m = head.match(/^\/\/\s*test-timeout-ms:\s*(\d+)\s*$/m);
  return m ? Number(m[1]) : null;
}
