// tests/batch-runner-recovery-and-routing.test.mjs — batch-runner.sh's
// rate-limit pause/resume, recovery-record reconcile (terminal-row
// protection + empty-column field alignment), spend_tier model routing,
// pre-screen discard log, and MCP isolation (#506).
//
// Extracted verbatim from test-all.mjs (Taiga SCOPE Story #2 / Task #14).
import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join, delimiter } from 'path';
import { tmpdir } from 'os';
import { pass, fail, run, rmSync, ROOT, getBash, toBashPath } from './helpers.mjs';

const ensureRelocatedBatchTools = (root) => {
  mkdirSync(join(root, 'src', 'tracker'), { recursive: true });
  mkdirSync(join(root, 'scripts', 'validation'), { recursive: true });
};

// ── 13. BATCH RATE-LIMIT PAUSE ──────────────────────────────────

console.log('\n13. Batch rate-limit pause');

try {
  const tmp = mkdtempSync(join(tmpdir(), 'co-batch-rate-'));
  const batchDir = join(tmp, 'batch');
  const fakeBin = join(tmp, 'bin');
  mkdirSync(batchDir, { recursive: true });
  mkdirSync(join(tmp, 'reports'), { recursive: true });
  mkdirSync(join(tmp, 'data'), { recursive: true });
  mkdirSync(fakeBin, { recursive: true });

  writeFileSync(join(batchDir, 'batch-runner.sh'), readFileSync(join(ROOT, 'batch/batch-runner.sh'), 'utf-8').replace(/\r\n/g, '\n'));
  if (process.platform === 'win32') {
    try { execFileSync(getBash(), ['-c', 'chmod +x batch/batch-runner.sh'], { cwd: tmp }); } catch {}
  } else {
    execFileSync('chmod', ['+x', join(batchDir, 'batch-runner.sh')]);
  }
  ensureRelocatedBatchTools(tmp);
  writeFileSync(join(tmp, 'src/tracker/merge.mjs'), 'console.log("merge fixture");\n');
  writeFileSync(join(tmp, 'scripts/validation/verify-pipeline.mjs'), 'console.log("verify fixture");\n');
  writeFileSync(join(batchDir, 'batch-prompt.md'), 'URL={{URL}}\nJD={{JD_FILE}}\nREPORT={{REPORT_NUM}}\n');
  writeFileSync(join(batchDir, 'batch-input.tsv'), [
    'id\turl\tsource\tnotes',
    '1\thttps://example.com/one\tfixture\t-',
    '2\thttps://example.com/two\tfixture\t-',
    '3\thttps://example.com/three\tfixture\t-',
  ].join('\n') + '\n');
  writeFileSync(join(fakeBin, 'claude'), [
    '#!/usr/bin/env bash',
    'echo "You\\x27ve hit your session limit · resets 12:30pm (Asia/Taipei)"',
    'exit 1',
  ].join('\n') + '\n');
  if (process.platform === 'win32') {
    try { execFileSync(getBash(), ['-c', 'chmod +x bin/claude'], { cwd: tmp }); } catch {}
  } else {
    execFileSync('chmod', ['+x', join(fakeBin, 'claude')]);
  }

  const env = { ...process.env, PATH: `${fakeBin}${delimiter}${process.env.PATH}` };
  const out = run(getBash(), [toBashPath(join(batchDir, 'batch-runner.sh')), '--parallel', '1', '--max-retries', '3', '--rate-limit-sleep', '0'], {
    cwd: tmp,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  }) || '';
  const state = readFileSync(join(batchDir, 'batch-state.tsv'), 'utf-8').trim().split('\n');
  const first = state[1]?.split('\t') || [];

  if (state.length === 2 && first[0] === '1' && first[2] === 'paused_rate_limit' && first[8] === '0') {
    pass('session-limit pauses batch without consuming retry budget or scheduling more jobs');
  } else {
    fail(`session-limit pause wrong: lines=${state.length}, first=${JSON.stringify(first)}, out=${JSON.stringify(out.slice(-240))}`);
  }

  writeFileSync(join(batchDir, 'batch-state.tsv'), [
    'id\turl\tstatus\tstarted_at\tcompleted_at\treport_num\tscore\terror\tretries',
    '1\thttps://example.com/one\tpaused_rate_limit\t2026-01-01T00:00:00Z\t2026-01-01T00:00:01Z\t001\t-\tsession-limit; paused\t0',
    '2\thttps://example.com/two\tfailed\t2026-01-01T00:00:00Z\t2026-01-01T00:00:01Z\t002\t-\tworker-crash\t1',
  ].join('\n') + '\n');
  const dry = run(getBash(), [toBashPath(join(batchDir, 'batch-runner.sh')), '--resume-paused', '--dry-run'], {
    cwd: tmp,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  }) || '';
  if (dry.includes('#1: https://example.com/one') && !dry.includes('#2: https://example.com/two')) {
    pass('--resume-paused dry-run selects paused jobs only');
  } else {
    fail(`--resume-paused selection wrong: ${dry}`);
  }

  rmSync(join(batchDir, 'batch-input.tsv'), { force: true });
  rmSync(join(batchDir, 'batch-prompt.md'), { force: true });
  rmSync(join(fakeBin, 'claude'), { force: true });
  writeFileSync(join(batchDir, 'batch-state.tsv'), [
    'id\turl\tstatus\tstarted_at\tcompleted_at\treport_num\tscore\terror\tretries',
    '1\thttps://example.com/one\tcompleted\t2026-01-01T00:00:00Z\t2026-01-01T00:00:01Z\t001\t4.5\t-\t0',
    '2\thttps://example.com/two\tcompleted\t2026-01-01T00:00:00Z\t2026-01-01T00:00:01Z\t002\tbad);system("oops")\t-\t0',
    '3\thttps://example.com/three\tskipped\t2026-01-01T00:00:00Z\t2026-01-01T00:00:01Z\t003\t3.5\tbelow-min-score\t0',
  ].join('\n') + '\n');
  const statusOnly = run(getBash(), [toBashPath(join(batchDir, 'batch-runner.sh')), '--status'], {
    cwd: tmp,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  }) || '';
  if (statusOnly.includes('Average score: 4.5/5 (1 scored)') && statusOnly.includes('bad);system("oops")')) {
    pass('--status reads existing state without full batch prerequisites');
  } else {
    fail(`--status prerequisite/score handling wrong: ${statusOnly}`);
  }

  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
} catch (e) {
  fail(`Batch rate-limit pause test crashed: ${e.message}`);
}

// ── 13b. RECOVERY-RECORD RECONCILE MUST NOT ROLL BACK TERMINAL ROWS ──

console.log('\n13b. Recovery-record reconcile vs terminal state');

try {
  const tmp = mkdtempSync(join(tmpdir(), 'co-batch-recon-'));
  const batchDir = join(tmp, 'batch');
  const recoveryDir = join(batchDir, 'batch-state-recovery.d');
  const fakeBin = join(tmp, 'bin');
  mkdirSync(recoveryDir, { recursive: true });
  mkdirSync(join(tmp, 'reports'), { recursive: true });
  mkdirSync(join(tmp, 'data'), { recursive: true });
  mkdirSync(fakeBin, { recursive: true });

  writeFileSync(join(batchDir, 'batch-runner.sh'), readFileSync(join(ROOT, 'batch/batch-runner.sh'), 'utf-8').replace(/\r\n/g, '\n'));
  if (process.platform === 'win32') {
    try { execFileSync(getBash(), ['-c', 'chmod +x batch/batch-runner.sh'], { cwd: tmp }); } catch {}
  } else {
    execFileSync('chmod', ['+x', join(batchDir, 'batch-runner.sh')]);
  }
  ensureRelocatedBatchTools(tmp);
  writeFileSync(join(tmp, 'src/tracker/merge.mjs'), 'console.log("merge fixture");\n');
  writeFileSync(join(tmp, 'scripts/validation/verify-pipeline.mjs'), 'console.log("verify fixture");\n');
  writeFileSync(join(batchDir, 'batch-prompt.md'), 'URL={{URL}}\nJD={{JD_FILE}}\nREPORT={{REPORT_NUM}}\n');
  writeFileSync(join(batchDir, 'batch-input.tsv'), [
    'id\turl\tsource\tnotes',
    '42\thttps://example.com/forty-two\tfixture\t-',
  ].join('\n') + '\n');

  // The offer already reached a terminal state, with a score and a
  // completion timestamp worth protecting.
  writeFileSync(join(batchDir, 'batch-state.tsv'), [
    'id\turl\tstatus\tstarted_at\tcompleted_at\treport_num\tscore\terror\tretries',
    '42\thttps://example.com/forty-two\tcompleted\t2026-08-07T00:00:00Z\t2026-08-07T00:05:00Z\t900\t8.5\t\t1',
  ].join('\n') + '\n');

  // A recovery record written EARLIER, while the lock was jammed, carrying
  // the pre-success rate_limited transition. Merging it blindly would drop
  // the score and re-queue the offer (rate_limited is not terminal).
  writeFileSync(join(recoveryDir, 'rec-stale1'),
    '42\thttps://example.com/forty-two\trate_limited\t2026-08-07T00:00:00Z\t\t900\t-\trate limited\t1\n');

  // check_prerequisites() aborts main() with "claude CLI not found" before
  // reconcile_recovery_records() runs when `claude` is absent from PATH, which
  // is the case on CI runners. Stub it (offer 42 is terminal, so no worker ever
  // invokes it) so the reconcile path is actually exercised, matching test 13.
  writeFileSync(join(fakeBin, 'claude'), '#!/usr/bin/env bash\nexit 0\n');
  if (process.platform === 'win32') {
    try { execFileSync(getBash(), ['-c', 'chmod +x bin/claude'], { cwd: tmp }); } catch {}
  } else {
    execFileSync('chmod', ['+x', join(fakeBin, 'claude')]);
  }

  run(getBash(), [toBashPath(join(batchDir, 'batch-runner.sh')), '--parallel', '1', '--rate-limit-sleep', '0'], {
    cwd: tmp,
    env: { ...process.env, PATH: `${fakeBin}${delimiter}${process.env.PATH}` },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const stateLines = readFileSync(join(batchDir, 'batch-state.tsv'), 'utf-8').trim().split('\n');
  const row = (stateLines.find(l => l.startsWith('42\t')) || '').split('\t');
  const [, , rowStatus, , rowCompleted, , rowScore] = row;

  if (rowStatus === 'completed' && rowScore === '8.5' && rowCompleted === '2026-08-07T00:05:00Z') {
    pass('reconcile leaves a terminal row intact when the recovery record is older');
  } else {
    fail(`reconcile rolled back a terminal row: status=${rowStatus} score=${rowScore} completed=${rowCompleted}`);
  }

  if (!existsSync(join(recoveryDir, 'rec-stale1'))) {
    pass('reconcile discards the superseded recovery record instead of retrying it every run');
  } else {
    fail('superseded recovery record was left in place — it would retry the rollback on every subsequent run');
  }

  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
} catch (e) {
  fail(`Recovery-record reconcile test crashed: ${e.message}`);
}

// ── 13c. RECOVERY-RECORD RECONCILE MUST NOT SHIFT FIELDS ON EMPTY COLUMNS ──

console.log('\n13c. Recovery-record reconcile field alignment (empty interior columns)');

try {
  const tmp = mkdtempSync(join(tmpdir(), 'co-batch-recon2-'));
  const batchDir = join(tmp, 'batch');
  const recoveryDir = join(batchDir, 'batch-state-recovery.d');
  const fakeBin = join(tmp, 'bin');
  mkdirSync(recoveryDir, { recursive: true });
  mkdirSync(join(tmp, 'reports'), { recursive: true });
  mkdirSync(join(tmp, 'data'), { recursive: true });
  mkdirSync(fakeBin, { recursive: true });

  writeFileSync(join(batchDir, 'batch-runner.sh'), readFileSync(join(ROOT, 'batch/batch-runner.sh'), 'utf-8').replace(/\r\n/g, '\n'));
  if (process.platform === 'win32') {
    try { execFileSync(getBash(), ['-c', 'chmod +x batch/batch-runner.sh'], { cwd: tmp }); } catch {}
  } else {
    execFileSync('chmod', ['+x', join(batchDir, 'batch-runner.sh')]);
  }
  ensureRelocatedBatchTools(tmp);
  writeFileSync(join(tmp, 'src/tracker/merge.mjs'), 'console.log("merge fixture");\n');
  writeFileSync(join(tmp, 'scripts/validation/verify-pipeline.mjs'), 'console.log("verify fixture");\n');
  writeFileSync(join(batchDir, 'batch-prompt.md'), 'URL={{URL}}\nJD={{JD_FILE}}\nREPORT={{REPORT_NUM}}\n');
  // Same claude stub as test 13/13b: check_prerequisites() aborts before
  // reconcile runs when claude is absent (CI has no claude). Offer 42 is
  // terminal, so no worker invokes it.
  writeFileSync(join(fakeBin, 'claude'), '#!/usr/bin/env bash\nexit 0\n');
  if (process.platform === 'win32') {
    try { execFileSync(getBash(), ['-c', 'chmod +x bin/claude'], { cwd: tmp }); } catch {}
  } else {
    execFileSync('chmod', ['+x', join(fakeBin, 'claude')]);
  }
  // Only a terminal offer is in the input, so main() processes nothing and the
  // merged row below is written solely by reconcile_recovery_records().
  writeFileSync(join(batchDir, 'batch-input.tsv'), [
    'id\turl\tsource\tnotes',
    '42\thttps://example.com/forty-two\tfixture\t-',
  ].join('\n') + '\n');

  // Offer 99 is NON-terminal (failed), so its recovery record takes the merge
  // path (not the superseded path). The record has an empty completed_at
  // (column 5) and an empty score (column 7) — exactly the interior columns a
  // tab-collapsing `IFS=$'\t' read` would drop, shifting every later field left.
  writeFileSync(join(batchDir, 'batch-state.tsv'), [
    'id\turl\tstatus\tstarted_at\tcompleted_at\treport_num\tscore\terror\tretries',
    '42\thttps://example.com/forty-two\tcompleted\t2026-08-07T00:00:00Z\t2026-08-07T00:05:00Z\t900\t8.5\t\t1',
    '99\thttps://example.com/99\tfailed\t2026-08-06T00:00:00Z\t\t800\t\tolderr\t1',
  ].join('\n') + '\n');
  writeFileSync(join(recoveryDir, 'rec-shift1'),
    '99\thttps://example.com/99\tfailed\t2026-08-07T09:00:00Z\t\t901\t\trate limited\t2\n');

  run(getBash(), [toBashPath(join(batchDir, 'batch-runner.sh')), '--parallel', '1', '--rate-limit-sleep', '0'], {
    cwd: tmp,
    env: { ...process.env, PATH: `${fakeBin}${delimiter}${process.env.PATH}` },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const stateLines = readFileSync(join(batchDir, 'batch-state.tsv'), 'utf-8').trim().split('\n');
  const row = (stateLines.find(l => l.startsWith('99\t')) || '').split('\t');
  const [, , status99, , completed99, report99, score99, error99, retries99] = row;

  if (status99 === 'failed' && completed99 === '' && report99 === '901' && score99 === '' && error99 === 'rate limited' && retries99 === '2') {
    pass('reconcile merges a record with empty interior columns without shifting fields');
  } else {
    fail(`reconcile shifted fields on empty columns: status=${status99} completed_at=${completed99} report=${report99} score=${score99} error=${error99} retries=${retries99}`);
  }

  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
} catch (e) {
  fail(`Recovery-record field-alignment test crashed: ${e.message}`);
}

// ── 14. BATCH SPEND TIER MODEL ROUTING ───────────────────────────

console.log('\n14. Batch spend_tier model routing');

// Helper: create a fully isolated tmp fixture for one spend_tier sub-test.
// Each sub-test gets its own mkdtempSync so no batch-state.tsv from a prior
// sub-test can bleed in, regardless of OS-level I/O ordering on CI runners.
function makeTierFixture(profileYml) {
  const tmp = mkdtempSync(join(tmpdir(), 'co-batch-tier-'));
  const batchDir = join(tmp, 'batch');
  const fakeBin = join(tmp, 'bin');
  const configDir = join(tmp, 'config');
  mkdirSync(batchDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(join(tmp, 'reports'), { recursive: true });
  mkdirSync(join(tmp, 'data'), { recursive: true });
  mkdirSync(fakeBin, { recursive: true });

  writeFileSync(join(batchDir, 'batch-runner.sh'), readFileSync(join(ROOT, 'batch/batch-runner.sh'), 'utf-8').replace(/\r\n/g, '\n'));
  if (process.platform === 'win32') {
    try { execFileSync(getBash(), ['-c', 'chmod +x batch/batch-runner.sh'], { cwd: tmp }); } catch {}
  } else {
    execFileSync('chmod', ['+x', join(batchDir, 'batch-runner.sh')]);
  }
  ensureRelocatedBatchTools(tmp);
  writeFileSync(join(tmp, 'src/tracker/merge.mjs'), 'console.log("merge fixture");\n');
  writeFileSync(join(tmp, 'scripts/validation/verify-pipeline.mjs'), 'console.log("verify fixture");\n');
  writeFileSync(join(batchDir, 'batch-prompt.md'), 'URL={{URL}}\nJD={{JD_FILE}}\nREPORT={{REPORT_NUM}}\n');
  writeFileSync(join(batchDir, 'batch-input.tsv'), [
    'id\turl\tsource\tnotes',
    '1\thttps://example.com/one\tfixture\t-',
  ].join('\n') + '\n');
  writeFileSync(join(configDir, 'profile.yml'), profileYml);
  writeFileSync(join(fakeBin, 'claude'), [
    '#!/usr/bin/env bash',
    'printf "%s\\n" "$@" > "$BATCH_ARG_FILE"',
    'exit 0',
  ].join('\n') + '\n');
  if (process.platform === 'win32') {
    try { execFileSync(getBash(), ['-c', 'chmod +x bin/claude'], { cwd: tmp }); } catch {}
  } else {
    execFileSync('chmod', ['+x', join(fakeBin, 'claude')]);
  }
  return { tmp, batchDir, fakeBin };
}

// economy tier
try {
  const { tmp, batchDir, fakeBin } = makeTierFixture('spend_tier: economy\n');
  const argFile = join(tmp, 'claude-argv.txt');
  const env = { ...process.env, PATH: `${fakeBin}${delimiter}${process.env.PATH}`, BATCH_ARG_FILE: argFile };
  const out = run(getBash(), [toBashPath(join(batchDir, 'batch-runner.sh')), '--parallel', '1'], { cwd: tmp, env, stdio: ['pipe', 'pipe', 'pipe'] }) || '';
  const argv = existsSync(argFile) ? readFileSync(argFile, 'utf-8') : '';
  if (argv.includes('--model') && argv.includes('claude-haiku-4-5') && out.includes('spend_tier=economy')) {
    pass('economy spend_tier resolves to claude-haiku-4-5');
  } else {
    fail(`economy spend_tier did not route to haiku: argv=${JSON.stringify(argv)}, out=${JSON.stringify(out.slice(-240))}`);
  }
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
} catch (e) { fail(`Batch spend_tier routing test crashed (economy): ${e.message}`); }

// premium tier
try {
  const { tmp, batchDir, fakeBin } = makeTierFixture('spend_tier: premium\n');
  const argFile = join(tmp, 'claude-argv.txt');
  const env = { ...process.env, PATH: `${fakeBin}${delimiter}${process.env.PATH}`, BATCH_ARG_FILE: argFile };
  const premiumOut = run(getBash(), [toBashPath(join(batchDir, 'batch-runner.sh')), '--parallel', '1'], { cwd: tmp, env, stdio: ['pipe', 'pipe', 'pipe'] }) || '';
  const premiumArgv = existsSync(argFile) ? readFileSync(argFile, 'utf-8') : '';
  if (premiumArgv.includes('--model') && premiumArgv.includes('claude-opus-5') && premiumOut.includes('spend_tier=premium')) {
    pass('premium spend_tier resolves to claude-opus-5');
  } else {
    fail(`premium spend_tier did not route to opus: argv=${JSON.stringify(premiumArgv)}, out=${JSON.stringify(premiumOut.slice(-240))}`);
  }
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
} catch (e) { fail(`Batch spend_tier routing test crashed (premium): ${e.message}`); }

// --model override takes precedence over spend_tier
try {
  const { tmp, batchDir, fakeBin } = makeTierFixture('spend_tier: premium\n');
  const argFile = join(tmp, 'claude-argv.txt');
  const env = { ...process.env, PATH: `${fakeBin}${delimiter}${process.env.PATH}`, BATCH_ARG_FILE: argFile };
  const overrideOut = run(getBash(), [toBashPath(join(batchDir, 'batch-runner.sh')), '--parallel', '1', '--model', 'claude-sonnet-5'], { cwd: tmp, env, stdio: ['pipe', 'pipe', 'pipe'] }) || '';
  const overrideArgv = existsSync(argFile) ? readFileSync(argFile, 'utf-8') : '';
  if (overrideArgv.includes('--model') && overrideArgv.includes('claude-sonnet-5') && !overrideArgv.includes('claude-opus-5') && overrideOut.includes('explicit --model override')) {
    pass('--model override takes precedence over spend_tier');
  } else {
    fail(`--model override did not win: argv=${JSON.stringify(overrideArgv)}, out=${JSON.stringify(overrideOut.slice(-240))}`);
  }
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
} catch (e) { fail(`Batch spend_tier routing test crashed (--model override): ${e.message}`); }

// missing spend_tier key defaults to standard
try {
  const { tmp, batchDir, fakeBin } = makeTierFixture('# no spend_tier key\nname: test\n');
  const argFile = join(tmp, 'claude-argv.txt');
  const env = { ...process.env, PATH: `${fakeBin}${delimiter}${process.env.PATH}`, BATCH_ARG_FILE: argFile };
  const standardDefaultOut = run(getBash(), [toBashPath(join(batchDir, 'batch-runner.sh')), '--parallel', '1'], { cwd: tmp, env, stdio: ['pipe', 'pipe', 'pipe'] }) || '';
  const standardDefaultArgv = existsSync(argFile) ? readFileSync(argFile, 'utf-8') : '';
  if (standardDefaultArgv.includes('--model') && standardDefaultArgv.includes('claude-sonnet-5') && standardDefaultOut.includes('spend_tier=standard')) {
    pass('missing spend_tier key defaults to standard tier (claude-sonnet-5)');
  } else {
    fail(`missing spend_tier did not default to standard: argv=${JSON.stringify(standardDefaultArgv)}, out=${JSON.stringify(standardDefaultOut.slice(-240))}`);
  }
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
} catch (e) { fail(`Batch spend_tier routing test crashed (missing key): ${e.message}`); }

// invalid spend_tier value falls back to standard with a warning
try {
  const { tmp, batchDir, fakeBin } = makeTierFixture('spend_tier: turbo\n');
  const argFile = join(tmp, 'claude-argv.txt');
  const env = { ...process.env, PATH: `${fakeBin}${delimiter}${process.env.PATH}`, BATCH_ARG_FILE: argFile };
  const invalidTierOut = run(getBash(), [toBashPath(join(batchDir, 'batch-runner.sh')), '--parallel', '1'], { cwd: tmp, env, stdio: ['pipe', 'pipe', 'pipe'] }) || '';
  const invalidTierArgv = existsSync(argFile) ? readFileSync(argFile, 'utf-8') : '';
  if (invalidTierArgv.includes('--model') && invalidTierArgv.includes('claude-sonnet-5') && invalidTierOut.includes('spend_tier=standard')) {
    pass('invalid spend_tier value falls back to standard tier (claude-sonnet-5)');
  } else {
    fail(`invalid spend_tier did not fall back to standard: argv=${JSON.stringify(invalidTierArgv)}, out=${JSON.stringify(invalidTierOut.slice(-240))}`);
  }
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
} catch (e) { fail(`Batch spend_tier routing test crashed (invalid value): ${e.message}`); }

// ── 14b. BATCH PRE-SCREEN DISCARD LOG ────────────────────────────

console.log('\n14b. Batch pre-screen discard log (log_discard helper)');

try {
  const tmp = mkdtempSync(join(tmpdir(), 'co-batch-discard-'));
  const batchDir = join(tmp, 'batch');
  mkdirSync(batchDir, { recursive: true });

  const runnerSrc = readFileSync(join(ROOT, 'batch/batch-runner.sh'), 'utf-8').replace(/\r\n/g, '\n');
  if (!runnerSrc.includes('log_discard()')) {
    fail('batch-runner.sh is missing the log_discard() helper required for the auditable discard log');
  } else {
    // Source only the function definitions (guard against `main "$@"` running)
    // by stripping the trailing invocation line, then call log_discard directly.
    const sourceable = runnerSrc.replace(/\nmain "\$@"\s*$/, '\n');
    writeFileSync(join(batchDir, 'batch-runner.lib.sh'), sourceable);
    const script = [
      'set -euo pipefail',
      `source "${toBashPath(join(batchDir, 'batch-runner.lib.sh'))}"`,
      'log_discard "7" "https://example.com/mismatch" "wrong seniority band"',
      `cat "${toBashPath(join(batchDir, 'logs', 'discard.log'))}"`,
    ].join('\n');
    const out = run(getBash(), ['-c', script], { cwd: tmp, stdio: ['pipe', 'pipe', 'pipe'] }) || '';
    const line = out.trim().split('\n').pop() || '';
    const cols = line.split('\t');

    if (
      cols.length === 4 &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(cols[0]) &&
      cols[1] === '7' &&
      cols[2] === 'https://example.com/mismatch' &&
      cols[3] === 'wrong seniority band'
    ) {
      pass('log_discard appends a one-line, auditable {timestamp, id, url, reason} record to batch/logs/discard.log');
    } else {
      fail(`log_discard output malformed: ${JSON.stringify(out)}`);
    }
  }

  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
} catch (e) {
  fail(`Batch pre-screen discard log test crashed: ${e.message}`);
}

// ── 15. BATCH RUNNER MCP ISOLATION (#506) ───────────────────────

console.log('\n15. Batch runner MCP isolation');

try {
  const batchRunner = readFileSync(join(ROOT, 'batch', 'batch-runner.sh'), 'utf-8');
  // Workers must be spawned with --strict-mcp-config so they don't inherit the
  // parent session's MCP servers (e.g. Playwright) and deadlock fighting over a
  // single browser when --parallel > 1 (issue #506).
  const claudeArgsLine = batchRunner
    .split('\n')
    .find(l => l.includes('claude_args=('));
  if (claudeArgsLine && claudeArgsLine.includes('--strict-mcp-config')) {
    pass('batch workers spawn with --strict-mcp-config (no inherited MCP)');
  } else {
    fail('batch-runner.sh worker spawn missing --strict-mcp-config (issue #506 regression)');
  }
} catch (e) {
  fail(`Batch runner MCP isolation test crashed: ${e.message}`);
}

