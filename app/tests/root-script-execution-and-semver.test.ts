// tests/root-script-execution-and-semver.test.ts — runs every root-level
// self-testable script from a throwaway sandbox copy of the repo (graceful
// exit on empty tracker data, slow-script budget warnings), plus CLI flag
// validation for assessment-log.ts (#2797) and reply-watch.mjs (#2743/#2745),
// and verify-cv-facts.mjs's hidden-vs-visible script-tag regression guard.
//
// Extracted verbatim from test-all.mjs (Taiga SCOPE Story #2 / Task #14).
import { PROCESS_TIMEOUT_MS } from './support/process-timeout.ts';
import { spawnSync } from 'child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync, symlinkSync } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { pathToFileURL } from 'url';
import { standaloneSuites, declaredTimeoutMs } from './support/canonical-layout.ts';
import { copyDirSync } from './support/sandbox-copy.ts';
import {
  pass, fail, warn, run, rmSync, formatRunFailure, createSandbox, releaseSandbox,
  sweepOrphanSandboxes, DEFAULT_SCRIPT_TIMEOUT_MS, ROOT, NODE,
} from './helpers.mjs';

// ── 2. SCRIPT EXECUTION ─────────────────────────────────────────

console.log('\n2. Script execution (graceful on empty data)');

// How much of its budget a script may consume before the suite says so. High
// enough that ordinary CI variance stays quiet, low enough to leave room to act
// before the kill: at 0.75 a 30s script warns at 22.5s, nearly a full run of
// headroom.
const SLOW_SCRIPT_WARN_FRACTION = 0.75;

const scripts = [
  { name: 'scripts/validation/cv-sync-check.mjs', expectExit: 1, allowFail: true }, // fails without cv.md (normal in repo)
  { name: 'scripts/validation/verify-pipeline.mjs', expectExit: 0 },
  // --dry-run: these scripts resolve ROOT from import.meta.url and write
  // data/applications.md (or data/pipeline.md) in place. On a provisioned working
  // copy with a real tracker present, running them without --dry-run mutates user
  // data. Harmless in this repo (no tracker shipped), risky for end users who run
  // tests inside their active SCOPE workspace.
  { name: 'src/cli/tracker/dedup.mjs --dry-run', expectExit: 0 },
  { name: 'src/tracker/merge.mjs --dry-run', expectExit: 0 },
  { name: 'src/cli/reconcile-pipeline.ts --dry-run', expectExit: 0 },
  { name: 'src/cli/analyze-patterns.ts --self-test', expectExit: 0 },
  { name: 'scripts/validation/check-table-freshness.ts --self-test', expectExit: 0 },
  { name: 'src/upskill/service.mjs --self-test', expectExit: 0 },
  { name: 'src/postings/detect-reposts.mjs --self-test', expectExit: 0 },
  { name: 'src/scan/discover-ats.ts --self-test', expectExit: 0 },
  { name: 'src/followup/process-quality.mjs --self-test', expectExit: 0 },
  { name: 'src/analytics/company-history.ts --self-test', expectExit: 0 },
  { name: 'src/followup/rejection-latency.ts --self-test', expectExit: 0 },
  { name: 'src/compensation/salary-gap.mjs --self-test', expectExit: 0 },
  { name: 'src/interview/negotiation-roi.mjs --self-test', expectExit: 0 },
  { name: 'src/analytics/funnel-velocity.ts --self-test', expectExit: 0 },
  { name: 'src/cli/cv/img-to-pdf.mjs --self-test', expectExit: 0 },
  { name: 'src/applications/assessment-log.ts --self-test', expectExit: 0 },
  { name: 'src/reports/weekly-digest.mjs --self-test', expectExit: 0 },
  { name: 'src/cli/cv/build-html.mjs --test', expectExit: 0 },
  { name: 'src/matching/jd-skill-gap.mjs --self-test', expectExit: 0 },
  { name: 'scripts/validation/story-provenance-check.mjs --self-test', expectExit: 0 },
  { name: 'scripts/validation/verify-cv-facts.mjs --self-test', expectExit: 0 },
  { name: 'src/contacts/service.mjs --self-test', expectExit: 0 },
  { name: 'src/companies/funded.ts --self-test', expectExit: 0 },
  { name: 'src/matching/invite-match.ts --self-test', expectExit: 0 },
  { name: 'scripts/validation/validate-portals.ts --file templates/portals.example.yml', expectExit: 0 },
  { name: 'scripts/validation/validate-untrusted-content-coverage.ts --self-test', expectExit: 0 },
  // The bare run needs AGENTS.md and the real modes/ tree sitting next to
  // it, which this throwaway single-file copy does not have. It runs from
  // ROOT in tests/data-contract-and-pdf-render.test.mjs.
  // Missing-file run: must exit 0 gracefully and hit no network. Do not use the
  // default portals.yml because end-user workspaces often have a real user-layer
  // portals file that would trigger a live remote sweep during tests.
  { name: 'scripts/validation/verify-portals.mjs --file .tmp-test-missing-portals.yml', expectExit: 0 },
  { name: 'src/postings/archive.ts --help', expectExit: 0 },
];

// Standalone suites (tests/standalone/*.test.ts): scripts-as-tests that own their exit code, so run-suites
// cannot import them. They are discovered by directory (tests/support/canonical-layout.ts), never listed by
// name here; a new one is picked up by being created in the right place. Each runs from the sandbox copy like
// the scripts above.
//
// A suite that genuinely needs more than the shared 30s budget declares it in its own header
// (`// test-timeout-ms: 180000`), so the outlier stays visible next to the code that causes it and a NEW slow
// suite still fails loudly instead of inheriting a budget sized for another one (#2906).
const standalone = standaloneSuites().map((rel) => {
  const timeoutMs = declaredTimeoutMs(rel);
  return { name: rel, expectExit: 0, ...(timeoutMs === null ? {} : { timeoutMs }) };
});
// SCOPE_STANDALONE_ONLY=<substring> narrows the standalone suites for a focused run; the self-test scripts above
// are then skipped too.
const standaloneFilter = process.env.SCOPE_STANDALONE_ONLY;
const runList = standaloneFilter
  ? standalone.filter((s) => s.name.includes(standaloneFilter))
  : [...scripts, ...standalone];

// Orphans from a run that was killed hard enough to skip even the signal
// handlers registered by createSandbox() (SIGKILL, power loss). Covers both
// the current tmpdir() location and the legacy ROOT-based one this sandbox
// used before it was moved out of the repo tree.
sweepOrphanSandboxes([
  { dir: tmpdir(), prefix: 'scope-script-test-' },
  { dir: ROOT, prefix: '.tmp-script-test-' },
]);

const scriptTmp = createSandbox('scope-script-test-');
try {
  // Dependency trees, git metadata and generated build output (node_modules, .git,
  // .next) are never copied, at any depth: see EXCLUDE_AT_ANY_DEPTH in
  // support/sandbox-copy.ts (#2387, Task #845).
  const excludeDirs = [
    // node_modules, .git and .next are not listed here — EXCLUDE_AT_ANY_DEPTH
    // drops them wherever they occur, root included.
    // No self-exclusion entry is needed here any more: scriptTmp now lives
    // under os.tmpdir(), never inside ROOT, so this copy can never recurse
    // into itself the way it could when the sandbox was a subdirectory of
    // the tree being copied.
    'data',
    'reports',
    '.playwright-mcp',
    'cdp-diff.patch',
    'cdp-diff-focused.patch',
    'test_diff.patch',
    'test_diff_utf8.patch',
  ];
  copyDirSync(ROOT, scriptTmp, ROOT, excludeDirs);

  // node_modules is never copied (see EXCLUDE_AT_ANY_DEPTH above), and Node's
  // module resolution walks UP from a script's own directory to find it —
  // that only reached ROOT/node_modules by accident while scriptTmp was a
  // subdirectory of ROOT. Now that it lives under os.tmpdir(), the walk-up
  // no longer crosses into ROOT, so scripts run from scriptTmp fail to
  // resolve real dependencies (js-yaml, etc.) unless a node_modules is
  // reachable from inside scriptTmp too — a symlink gets there without an
  // expensive full copy.
  const ensureSandboxRuntime = (relEntry = null) => {
    const sandboxModules = join(scriptTmp, 'node_modules');
    if (!existsSync(sandboxModules) && existsSync(join(ROOT, 'node_modules'))) {
      symlinkSync(join(ROOT, 'node_modules'), sandboxModules, 'dir');
    }
    if (relEntry) {
      const source = join(ROOT, relEntry);
      const target = join(scriptTmp, relEntry);
      if (!existsSync(source)) throw new Error(`sandbox source entry disappeared: ${relEntry}`);
      if (!existsSync(target)) {
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(source, target);
      }
    }
  };
  ensureSandboxRuntime();

  mkdirSync(join(scriptTmp, 'data'), { recursive: true });
  mkdirSync(join(scriptTmp, 'reports'), { recursive: true });
  writeFileSync(
    join(scriptTmp, 'data', 'applications.md'),
    '# Applications\n\n| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n|---|---|---|---|---|---|---|---|---|\n',
    'utf-8'
  );

  for (const script of runList) {
    const { name, allowFail, timeoutMs } = script;
    const parts = name.split(' ');
    const scriptFile = parts[0];
    const args = parts.slice(1);
    // WHETHER a budget was declared is read from the key's presence, never
    // inferred from its value. Every in-band sentinel here is also a value
    // somebody could write, and each one costs a bug: the first draft used
    // `??` for the budget and truthiness for the override, so `timeoutMs: 0`
    // meant "no budget" to one line and "default" to the next; the second used
    // `null` as its absent-marker, so an explicit `timeoutMs: null` skipped
    // validation and silently took the default. `hasOwn` cannot be spoofed by
    // a value, so the question has one answer.
    //
    // A declared-but-unusable value then fails loudly rather than falling back.
    // This list is hand-edited, so a bad entry is a typo in the suite's own
    // definition, and quietly substituting the default would hide it behind the
    // very budget it was trying to set. `timeoutMs: undefined` is caught too —
    // writing the key at all is a claim, and an unusable claim is a mistake.
    // Integer, not merely finite: execFileSync rejects a fractional timeout with
    // ERR_OUT_OF_RANGE, so `timeoutMs: 0.5` would pass a "looks like a number"
    // check here and then blow up inside the run with an error about neither
    // this list nor this script. Validation that stops short of what the
    // consumer accepts just moves the failure somewhere less legible.
    const declared = Object.hasOwn(script, 'timeoutMs');
    if (declared && (!Number.isInteger(timeoutMs) || timeoutMs <= 0)) {
      fail(`${name} declares an unusable timeoutMs (${String(timeoutMs)}) — must be a positive integer number of milliseconds`);
      continue;
    }
    const budgetMs = declared ? timeoutMs : DEFAULT_SCRIPT_TIMEOUT_MS;
    ensureSandboxRuntime(scriptFile);
    const startedAt = Date.now();
    // Spread rather than defaulted: `{ timeout: undefined }` reads to
    // execFileSync as "no timeout at all", which would turn a hung script into
    // a hung CI job. Absent means absent, so run()'s own default stands.
    const result = run(NODE, [join(scriptTmp, scriptFile), ...args], {
      cwd: scriptTmp,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(declared ? { timeout: timeoutMs } : {}),
    });
    const elapsedMs = Date.now() - startedAt;
    // A budget a script can raise for itself is a place to hide in, unless
    // something still notices it creeping. Nothing did: the reason
    // tracker-writer-lock-tests.ts was killed rather than flagged is that
    // spending 29 of its 30 seconds looked exactly like spending 2 — the suite
    // reported "runs OK" either way, right up to the run where it did not.
    //
    // So the ceiling is not the only signal any more. A script that eats most
    // of its budget says so while it is still passing, which is the point at
    // which someone can act. This is a WARNING rather than a failure on
    // purpose: a loaded runner is a normal reason to be slow, and turning that
    // into a red run would trade one false failure for another.
    if (result !== null && elapsedMs > budgetMs * SLOW_SCRIPT_WARN_FRACTION) {
      warn(`${name} used ${(elapsedMs / 1000).toFixed(1)}s of its ${(budgetMs / 1000).toFixed(0)}s budget `
        + `(${Math.round((elapsedMs / budgetMs) * 100)}%) — it is passing, but it is close to being killed for time`);
    }
    if (result !== null) {
      // The duration and budget are printed for EVERY script, not only slow ones, so a CI log shows each
      // suite's real cost and a creeping suite is visible before the 75% warning (#905 round 7).
      pass(`${name} runs OK (${(elapsedMs / 1000).toFixed(1)}s of ${(budgetMs / 1000).toFixed(0)}s)`);
    } else if (allowFail) {
      warn(`${name} exited with error (expected without user data)`);
    } else {
      // Include the child's exit status and streams. Without them a CI-only
      // failure arrives as a bare `<name> crashed`: no stack, no assertion
      // text, no exit code, and nothing a reader can act on.
      fail(`${name} crashed${formatRunFailure()}`);
    }
  }

  // assessment-log.ts CLI contract (#2797): help aliases print one shared
  // usage block, unknown leading-dash arguments fail loudly, and the existing
  // add/summary paths still accept ordinary values that merely contain dashes.
  {
    ensureSandboxRuntime('src/applications/assessment-log.ts');
    const assessmentCli = (...argv) => spawnSync(NODE, [join(scriptTmp, 'src/applications/assessment-log.ts'), ...argv], {
      cwd: scriptTmp,
      encoding: 'utf-8',
      timeout: PROCESS_TIMEOUT_MS,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const helpR = assessmentCli('--help');
    const hR = assessmentCli('-h');
    if (helpR.status === 0 && hR.status === 0 && helpR.stdout.includes('Usage:')
        && helpR.stdout.includes('--self-test') && hR.stdout === helpR.stdout
        && helpR.stderr === '' && hR.stderr === '') {
      pass('assessment-log.ts --help/-h print the shared usage block and exit 0 (#2797)');
    } else {
      fail(`assessment-log.ts help handling broken: ${JSON.stringify({ help: { status: helpR.status, stdout: helpR.stdout, stderr: helpR.stderr }, h: { status: hR.status, stdout: hR.stdout, stderr: hR.stderr } })}`);
    }

    const typoR = assessmentCli('--sumary');
    const misplacedAddFlagR = assessmentCli('--company', 'Acme-Co');
    if (typoR.status === 1 && typoR.stderr.includes('unrecognized flag')
        && typoR.stderr.includes('--sumary') && typoR.stderr.includes('Valid flags:')
        && typoR.stderr.includes('Usage:') && typoR.stdout === ''
        && misplacedAddFlagR.status === 1 && misplacedAddFlagR.stderr.includes('--company')) {
      pass('assessment-log.ts rejects and names an unrecognized leading-dash flag (#2797)');
    } else {
      fail(`assessment-log.ts unknown flag handling broken: ${JSON.stringify({ typo: { status: typoR.status, stdout: typoR.stdout, stderr: typoR.stderr }, misplacedAddFlag: { status: misplacedAddFlagR.status, stdout: misplacedAddFlagR.stdout, stderr: misplacedAddFlagR.stderr } })}`);
    }

    const addR = assessmentCli(
      'add', '--company', 'Acme-Co', '--platform', 'eSkill', '--subject',
      '-Data-Analysis', '--threshold', '70', '--score', '85'
    );
    const summaryR = assessmentCli('--summary');
    let added = null;
    try { added = JSON.parse(addR.stdout); } catch {}
    if (addR.status === 0 && added?.added === true
        && added.row?.[1] === 'Acme-Co' && added.row?.[4] === '-Data-Analysis'
        && summaryR.status === 0 && summaryR.stdout.includes('Acme-Co')
        && summaryR.stdout.includes('Data-Analysis')) {
      pass('assessment-log.ts preserves add/summary flags and dash-containing values (#2797 regression)');
    } else {
      fail(`assessment-log.ts existing CLI behavior regressed: ${JSON.stringify({ add: { status: addR.status, stdout: addR.stdout, stderr: addR.stderr }, summary: { status: summaryR.status, stdout: summaryR.stdout, stderr: summaryR.stderr } })}`);
    }
  }

  // reply-watch.mjs CLI flag validation (#2743). main() used to read
  // process.argv[2] purely positionally with no flag checking: `--help` or
  // any typo'd flag silently became the "candidates path" argument, and
  // since that "path" doesn't exist, ensureCandidatesFile() created a real
  // file named e.g. `--help` on disk. Mirrors the scan-ats-full.ts
  // KNOWN_FLAGS precedent (#1633/#1635): --help/-h print usage and exit 0,
  // any other flag-looking arg is rejected with exit 1 — neither path
  // should ever touch the filesystem.
  {
    ensureSandboxRuntime('src/cli/reply-watch.mjs');
    const replyWatchCli = (...argv) => spawnSync(NODE, [join(scriptTmp, 'src/cli/reply-watch.mjs'), ...argv], {
      cwd: scriptTmp,
      encoding: 'utf-8',
      timeout: PROCESS_TIMEOUT_MS,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const helpR = replyWatchCli('--help');
    const hR = replyWatchCli('-h');
    const bogusR = replyWatchCli('--bogus');

    const helpOk = helpR.status === 0 && /Usage:/.test(helpR.stdout)
      && !existsSync(join(scriptTmp, '--help'));
    const hOk = hR.status === 0 && /Usage:/.test(hR.stdout)
      && !existsSync(join(scriptTmp, '-h'));
    const bogusOk = bogusR.status === 1 && /unrecognized flag/.test(bogusR.stderr)
      && bogusR.stderr.includes('--bogus') && !existsSync(join(scriptTmp, '--bogus'));

    if (helpOk && hOk && bogusOk) {
      pass('reply-watch.mjs rejects --help/-h/unrecognized flags without creating a stray candidates file (#2743)');
    } else {
      fail(`reply-watch.mjs flag validation broken: help=${JSON.stringify({ status: helpR.status, stdout: helpR.stdout, exists: existsSync(join(scriptTmp, '--help')) })} h=${JSON.stringify({ status: hR.status, stdout: hR.stdout, exists: existsSync(join(scriptTmp, '-h')) })} bogus=${JSON.stringify({ status: bogusR.status, stderr: bogusR.stderr, exists: existsSync(join(scriptTmp, '--bogus')) })}`);
    }

    // CodeRabbit (#2745): --help paired with an unrecognized flag must still
    // reject — unknown-flag validation has to run before --help short-circuits,
    // otherwise `reply-watch.mjs --help --bogus` would exit 0 instead of erroring.
    const mixedR = replyWatchCli('--help', '--bogus');
    const mixedOk = mixedR.status === 1 && /unrecognized flag/.test(mixedR.stderr)
      && mixedR.stderr.includes('--bogus') && !/Usage:/.test(mixedR.stdout)
      && !existsSync(join(scriptTmp, '--help')) && !existsSync(join(scriptTmp, '--bogus'));
    if (mixedOk) {
      pass('reply-watch.mjs rejects an unrecognized flag even when --help is also present (#2745)');
    } else {
      fail(`reply-watch.mjs --help+--bogus should still error, not exit clean: ${JSON.stringify({ status: mixedR.status, stdout: mixedR.stdout, stderr: mixedR.stderr })}`);
    }

    // Regression: the existing no-args-uses-default and explicit-path
    // behaviors must be unchanged by the new flag-parsing gate. Both run to
    // completion here — the copied scriptTmp tracker has zero rows, so no
    // candidates ever match an application, no update-recommendation prompt
    // fires, and the process exits on its own without touching stdin.
    const defaultCandidatesFile = join(scriptTmp, 'data', 'reply-candidates.json');
    const noArgsR = replyWatchCli();
    const noArgsOk = noArgsR.status === 0 && existsSync(defaultCandidatesFile)
      && /application updates need review/.test(noArgsR.stdout);

    const explicitPath = join(scriptTmp, 'my-candidates.json');
    const explicitR = replyWatchCli(explicitPath);
    const explicitOk = explicitR.status === 0 && existsSync(explicitPath)
      && /application updates need review/.test(explicitR.stdout);

    if (noArgsOk && explicitOk) {
      pass('reply-watch.mjs no-args-uses-default and explicit-path behaviors unchanged (#2743 regression)');
    } else {
      fail(`reply-watch.mjs regression broken: noArgs=${JSON.stringify({ status: noArgsR.status, exists: existsSync(defaultCandidatesFile) })} explicit=${JSON.stringify({ status: explicitR.status, exists: existsSync(explicitPath) })}`);
    }
  }
} finally {
  releaseSandbox(scriptTmp);
}

try {
  const tmp = mkdtempSync(join(tmpdir(), 'scope-cv-facts-'));
  const hiddenScriptMetric = join(tmp, 'hidden-script-metric.html');
  const visibleMetric = join(tmp, 'visible-metric.html');
  writeFileSync(
    hiddenScriptMetric,
    '<html><body><script>const claim = "500 users";</script\t\n bar><p>Generated CV</p></body></html>'
  );
  writeFileSync(
    visibleMetric,
    '<html><body><p>Improved onboarding for 500 users.</p></body></html>'
  );

  const hiddenResult = run(NODE, ['scripts/validation/verify-cv-facts.mjs', hiddenScriptMetric], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (hiddenResult !== null) {
    pass('verify-cv-facts strips script tags with irregular closing tags');
  } else {
    fail('verify-cv-facts treated script contents as visible CV facts');
  }

  const visibleResult = run(NODE, ['scripts/validation/verify-cv-facts.mjs', visibleMetric], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (visibleResult === null) {
    pass('verify-cv-facts still flags visible unsupported metrics');
  } else {
    fail('verify-cv-facts missed a visible unsupported metric');
  }

  rmSync(tmp, { recursive: true, force: true });
} catch (e) {
  fail(`verify-cv-facts regression tests crashed: ${e.message}`);
}
