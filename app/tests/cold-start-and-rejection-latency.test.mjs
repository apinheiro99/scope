// tests/cold-start-and-rejection-latency.test.mjs — doctor.ts's deterministic
// cold-start/onboarding trigger (incl. #1369 auto-copy of _profile.md/
// _custom.md templates), rejection-latency.ts's mode-doc wiring and its
// read-only-by-construction fs import guard (#2013), and helpers.mjs's
// formatRunFailure over-long-stream clipping (#3035, keeps both head and tail).
//
// Extracted verbatim from test-all.mjs (Taiga SCOPE Story #2 / Task #14).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { pass, fail, run, rmSync, formatRunFailure, ROOT, NODE } from './helpers.mjs';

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

// ── 12. COLD-START TRIGGER ──────────────────────────────────────

console.log('\n12. Cold-start trigger (deterministic onboarding state)');

try {
  // Virgin env: none of the 4 user-layer prerequisites present → must onboard.
  const virgin = mkdtempSync(join(tmpdir(), 'co-cold-'));
  const v = JSON.parse(run(NODE, ['src/cli/doctor.ts', '--json', '--target', virgin]) || '{}');
  if (
    v.onboardingNeeded === true &&
    Array.isArray(v.missing) &&
    v.missing.length === 4 &&
    Array.isArray(v.warnings)
  ) {
    pass('Virgin env → onboarding triggered (4 prerequisites missing)');
  } else {
    fail(`Virgin env not flagged for onboarding: ${JSON.stringify(v)}`);
  }
  rmSync(virgin, { recursive: true, force: true });

  // Fully provisioned env: all 4 present → must NOT onboard.
  const ready = mkdtempSync(join(tmpdir(), 'co-ready-'));
  mkdirSync(join(ready, 'config'), { recursive: true });
  mkdirSync(join(ready, 'modes'), { recursive: true });
  for (const f of ['cv.md', 'config/profile.yml', 'modes/_profile.md', 'portals.yml']) {
    writeFileSync(join(ready, f), 'x');
  }
  const r = JSON.parse(run(NODE, ['src/cli/doctor.ts', '--json', '--target', ready]) || '{}');
  if (r.onboardingNeeded === false && Array.isArray(r.warnings)) {
    pass('Provisioned env → no onboarding');
  } else {
    fail(`Provisioned env falsely flagged for onboarding: ${JSON.stringify(r)}`);
  }
  rmSync(ready, { recursive: true, force: true });

  // Auto-copy template: when modes/_profile.md or modes/_custom.md is missing but template exists,
  // doctor --json auto-copies them, records them in autoCopied, and does not report them as missing (#1369).
  const autoCopy = mkdtempSync(join(tmpdir(), 'co-autocopy-'));
  mkdirSync(join(autoCopy, 'config'), { recursive: true });
  mkdirSync(join(autoCopy, 'modes'), { recursive: true });
  for (const f of ['cv.md', 'config/profile.yml', 'portals.yml']) {
    writeFileSync(join(autoCopy, f), 'x');
  }
  writeFileSync(join(autoCopy, 'modes/_profile.template.md'), '# profile template\n');
  writeFileSync(join(autoCopy, 'modes/_custom.template.md'), '# custom template\n');
  const ac = JSON.parse(run(NODE, ['src/cli/doctor.ts', '--json', '--target', autoCopy]) || '{}');
  if (
    ac.onboardingNeeded === false &&
    Array.isArray(ac.missing) &&
    ac.missing.length === 0 &&
    Array.isArray(ac.autoCopied) &&
    ac.autoCopied.includes('modes/_profile.md') &&
    ac.autoCopied.includes('modes/_custom.md') &&
    existsSync(join(autoCopy, 'modes/_profile.md')) &&
    readFileSync(join(autoCopy, 'modes/_profile.md'), 'utf-8') === '# profile template\n' &&
    existsSync(join(autoCopy, 'modes/_custom.md')) &&
    readFileSync(join(autoCopy, 'modes/_custom.md'), 'utf-8') === '# custom template\n'
  ) {
    pass('Auto-copy template → modes/_profile.md and modes/_custom.md copied silently in --json mode (#1369)');
  } else {
    fail(`Auto-copy template failed in --json mode: ${JSON.stringify(ac)}`);
  }
  rmSync(autoCopy, { recursive: true, force: true });

} catch (e) {
  fail(`Cold-start trigger test crashed: ${e.message}`);
}

// ── REJECTION LATENCY (#2013) ───────────────────────────────────
// rejection-latency.ts's own --self-test (invoked above via the CLI-check
// table) covers latency math, role-aware matching, and the suggestion-row
// format. This section pins the mode-doc wiring and the suggestion-only
// guarantees. (The signal ships a single courtesy-days threshold; a
// jurisdiction-backed statutory tier was removed — see PR #2014 review.)

console.log('\n71. Rejection-latency signal wired into followup mode (#2013)');

try {
  const followupModeDoc = readFile('modes/followup.md');
  const rejectionLatencySrc = readFile('src/followup/rejection-latency.ts');

  if (followupModeDoc.includes('src/followup/rejection-latency.ts')) {
    pass('followup mode runs rejection-latency.ts and surfaces flags as reminders');
  } else {
    fail('followup mode missing the rejection-latency.ts check step');
  }

  if (/Never write to `data\/blacklist\.md`/.test(followupModeDoc)) {
    pass('followup mode restates the suggestion-only blacklist guarantee (#1742)');
  } else {
    fail('followup mode missing the never-write blacklist guarantee for latency flags');
  }

  if (followupModeDoc.includes('[Render in {language.output}')) {
    pass('followup latency reminders use the {language.output} localization pattern');
  } else {
    fail('followup latency reminders missing the {language.output} localization pattern');
  }

  if (!/STATUTORY_THRESHOLDS|resolveJurisdiction|--jurisdiction/.test(rejectionLatencySrc)) {
    pass('rejection-latency.ts carries no statutory tier (courtesy-only, CodeRabbit PR #2014 review)');
  } else {
    fail('rejection-latency.ts still references the removed statutory tier / jurisdiction resolution');
  }

  if (rejectionLatencySrc.includes('not legal advice')) {
    pass('rejection-latency.ts carries the not-legal-advice disclaimer');
  } else {
    fail('rejection-latency.ts missing the not-legal-advice disclaimer');
  }

  // Read-only-ness, enforced structurally at the import boundary rather than
  // by pattern-matching call sites: every `fs` import must be a named import
  // from a whitelist of read-only APIs (no default/namespace import that
  // would smuggle in fs.writeFileSync/fs.promises), no require(), and no
  // dynamic import of fs — so no mutation API is reachable at all.
  const READ_ONLY_FS = new Set(['readFileSync', 'existsSync']);
  const fsImports = [...rejectionLatencySrc.matchAll(/import\s*(.*?)\s*from\s*['"]((?:node:)?fs(?:\/promises)?)['"]/g)];
  const fsImportViolations = [];
  for (const [, clause, module] of fsImports) {
    if (module.endsWith('/promises')) {
      // fs/promises is rejected wholesale: even its "read-only" surface sits
      // next to open(), which returns writable FileHandles that bypass any
      // mutation-name blacklist. The script has no async fs needs.
      fsImportViolations.push(module);
      continue;
    }
    const named = clause.match(/^\{([^}]*)\}$/);
    if (!named) {
      fsImportViolations.push(clause); // default or namespace import — full fs surface
      continue;
    }
    for (const name of named[1].split(',').map(s => s.trim()).filter(Boolean)) {
      if (!READ_ONLY_FS.has(name.replace(/\s+as\s+.*$/, ''))) fsImportViolations.push(name);
    }
  }
  if (fsImports.length > 0 && fsImportViolations.length === 0) {
    pass('rejection-latency.ts fs imports are restricted to read-only APIs (readFileSync/existsSync)');
  } else {
    fail(`rejection-latency.ts fs import surface is not read-only: ${fsImportViolations.join(', ') || 'no fs import found'}`);
  }

  if (!/\brequire\s*\(/.test(rejectionLatencySrc) && !/import\s*\(\s*['"](?:node:)?fs/.test(rejectionLatencySrc)) {
    pass('rejection-latency.ts has no require() or dynamic fs import escape hatch');
  } else {
    fail('rejection-latency.ts uses require() or a dynamic fs import — read-only guarantee not verifiable');
  }

  if (!/\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|openSync|writeSync|unlinkSync|rmSync|rmdirSync|mkdirSync|renameSync|truncateSync|copyFileSync)\b/.test(rejectionLatencySrc)) {
    pass('rejection-latency.ts references no filesystem mutation APIs (suggestion-only by construction)');
  } else {
    fail('rejection-latency.ts contains file-write APIs; it must never write user data');
  }
} catch (e) {
  fail(`rejection-latency wiring check: ${e.message}`);
}

// ---------------------------------------------------------------------------
console.log('\n72. formatRunFailure keeps the END of an over-long stream (#3035)');

try {
  // A red run is the only time this output is read, so what it keeps decides
  // whether a CI failure is actionable. It kept the head. For the suites here,
  // which print a tick per assertion, the head is the setup that PASSED and the
  // tail carries the `Results:` line and the newest cases — so the later a case
  // was added, the more certain it was to be cut. windows-latest cut
  // agent-inbox-tests.mjs mid-word, one assertion short of the §8 verdict added
  // specifically to attribute that failure.
  //
  // Drive it through a real failing run() rather than by reaching into the
  // module's private lastFailure, so this covers the path CI actually takes.
  const CAP = 1200;
  const HEAD = 'HEAD-MARKER-AN-EARLY-STACK-WOULD-SIT-HERE';
  const marker = 'TAIL-MARKER-THE-RESULTS-LINE-SITS-HERE';
  const FILL = 8000;
  // One line, no newlines. formatRunFailure re-indents every newline in the
  // clipped text, which would inflate any length measured off the rendered
  // string; a newline-free payload keeps the arithmetic below exact.
  //
  // Exit from the write CALLBACK, not the next statement: stdout to a pipe is
  // async, and the process-exit call discards whatever has not flushed —
  // which would silently shrink the fixture and make the cap assertion pass
  // for the wrong reason.
  //
  // EXIT_CALL is built by concatenation so this file's source text never
  // contains that literal substring — run-suites.mjs's discovered-suite
  // guard scans for it (to catch a suite forging the runner's own exit
  // code) and would otherwise mistake this child-process eval string's
  // exit call for code in THIS file. Runtime behavior of the spawned
  // child is unchanged.
  const EXIT_CALL = 'process' + '.exit';
  const okOut = run(NODE, ['-e',
    `process.stdout.write('${HEAD}' + 'x'.repeat(${FILL}) + '${marker}', () => ${EXIT_CALL}(1));`]);
  const streamLen = HEAD.length + FILL + marker.length;

  if (okOut !== null) {
    fail('formatRunFailure fixture: the child was expected to exit non-zero');
  } else {
    const rendered = formatRunFailure(CAP);

    if (rendered.includes(marker)) {
      pass('formatRunFailure keeps the tail of an over-long stdout (the failure summary)');
    } else {
      fail('formatRunFailure dropped the tail — a red run loses its newest assertions and its Results line');
    }

    // Never zero head: an early stack trace is the other common shape, and
    // keeping only the tail would just invert the bug rather than fix it.
    if (rendered.includes(HEAD)) {
      pass('formatRunFailure still keeps the head (an early stack trace survives too)');
    } else {
      fail('formatRunFailure dropped the head — tail-only inverts the original defect');
    }

    if (/\.\.\. \(\d+ more chars elided\)/.test(rendered)) {
      pass('formatRunFailure marks the elision with the dropped-character count');
    } else {
      fail('formatRunFailure elides silently — a reader cannot tell output is missing');
    }

    // The cap is a promise about the returned string, so the marker's own
    // width has to come out of the budget rather than sit on top of it.
    //
    // Measure via the reported dropped-count rather than off `rendered`: the
    // caller re-indents newlines and prefixes ` (exit N)\n    stdout: `, so the
    // rendered length is not the clipped length. kept = streamLen - dropped is
    // exact, and this fixture has no newlines of its own to be re-indented.
    const elided = rendered.match(/\.\.\. \((\d+) more chars elided\)/);
    if (!elided) {
      fail('formatRunFailure cap check: no elision marker to measure against');
    } else {
      const dropped = Number(elided[1]);
      const markerLen = `\n    ... (${dropped} more chars elided)\n`.length;
      const clipped = (streamLen - dropped) + markerLen;
      if (clipped <= CAP) {
        pass(`formatRunFailure keeps the clipped stream within maxChars, marker included (${clipped} <= ${CAP})`);
      } else {
        fail(`formatRunFailure overruns its own cap: ${clipped} chars returned for maxChars=${CAP} (marker not budgeted)`);
      }
    }

    // Squeeze the content budget down to exactly two characters — the smallest
    // that can still hold both ends. Math.floor(budget * 0.35) is 0 below
    // budget 3, so without a floor the head vanishes here and the tail takes
    // everything, which is the inversion this whole case exists to prevent.
    //
    // Own fixture with single-character boundaries that appear nowhere else in
    // the rendered output — not in ` (exit 1)`, not in `stdout: `, not in the
    // marker — so "both ends survived" is asserted precisely rather than by
    // matching a letter that could have come from anywhere.
    const TINY_FILL = 500;
    const okTiny = run(NODE, ['-e',
      `process.stdout.write('<' + 'x'.repeat(${TINY_FILL}) + '>', () => ${EXIT_CALL}(1));`]);
    if (okTiny !== null) {
      fail('formatRunFailure tiny-budget fixture: the child was expected to exit non-zero');
    } else {
      const tinyLen = TINY_FILL + 2;
      const tinyCap = `\n    ... (${tinyLen} more chars elided)\n`.length + 2;
      const tiny = formatRunFailure(tinyCap);
      if (tiny.includes('<') && tiny.includes('>')) {
        pass('formatRunFailure keeps both ends even at a two-character content budget');
      } else {
        fail(`formatRunFailure drops an end at a two-character budget (head=${tiny.includes('<')}, tail=${tiny.includes('>')})`);
      }
    }
  }
} catch (e) {
  fail(`formatRunFailure clipping check: ${e.message}`);
}
