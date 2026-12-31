// tests/gmail/gmail-failure-persistence.test.ts — the scheduler persists the
// failure class (from the child's exit code) and the original cause (from the
// dedicated failure channel) on the scheduler_occurrences row
// (Taiga SCOPE Story #41 / Task #49).
//
// Sandbox only: temp PostgreSQL DB + temp log dir via env BEFORE the modules load,
// and a stub child script instead of the real intake — no Google, no secrets,
// no write to app/PostgreSQL test database. No stdout/stderr or log scraping is involved:
// one case prints an "invalid_grant" line to stdout and must still be `unknown`.
//
// Run: node tests/gmail/gmail-failure-persistence.test.ts

import { pass, fail, ROOT, rmSync } from '../helpers.mjs';
import { mkdtempSync, writeFileSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';

const savedEnv = Object.fromEntries(["SCOPE_DB", "SCOPE_MASTER_KEY_PATH", "SCOPE_LOG_DIR", "TMPDIR"].map((k) => [k, process.env[k]]));
const dir = mkdtempSync(join(tmpdir(), 'gmail-failure-persistence-'));
process.env.TMPDIR = dir;
const dbPath = join(dir, 'scope-test');
process.env.SCOPE_DB = dbPath;
process.env.SCOPE_LOG_DIR = join(dir, 'logs');
process.env.SCOPE_MASTER_KEY_PATH = join(dir, '.master-key');

const href = (...p) => pathToFileURL(join(ROOT, ...p)).href;
const { DbDriver } = await import(href('src', 'db', 'driver.ts'));
const { claimOccurrence } = await import(href('lib', 'scheduler-occurrence-store.ts'));
const { executeClaimedOccurrence, runIntakeOnce } = await import(href('src', 'gmail-intake-scheduler.ts'));
const { DEFAULT_POLICY } = await import(href('src', 'logger.ts'));

// Stub child: behaviour chosen by argv[2]; reports on the channel exactly like
// src/gmail-failure-channel.ts's writeFailureDetail (file path from env).
const stub = join(dir, 'stub-child.mjs');
writeFileSync(
  stub,
  `import { writeFileSync } from 'node:fs';
const mode = process.argv[2];
const report = (cls, message) => writeFileSync(process.env.EMAIL_INTAKE_FAILURE_FILE, JSON.stringify({ class: cls, message }));
function run() {
  if (mode === 'invalid_grant') { report('auth_invalid_grant', 'invalid_grant: Token has been expired or revoked.'); return 10; }
  if (mode === 'network') { report('network', 'ENOTFOUND: getaddrinfo ENOTFOUND oauth2.googleapis.com'); return 13; }
  if (mode === 'unknown') { report('unknown', 'unexpected boom'); return 1; }
  if (mode === 'silent_exit_10') return 10;
  if (mode === 'stdout_only') { console.log('invalid_grant: Token has been expired or revoked.'); console.error('oauth invalid_grant'); return 1; }
  if (mode === 'liar') { report('network', 'channel says network'); return 10; }
  return 0;
}
process.exitCode = run();
`,
);

const db = new DbDriver(dbPath);
let n = 0;
async function runCase(mode) {
  const scheduledFor = new Date(Date.UTC(2026, 9, 6, 12, 0, n++)).toISOString();
  const runId = `stub-${mode}-${n}`;
  const claimed = await claimOccurrence(db, { jobKey: 'gmail-intake', scheduledFor, runId });
  await executeClaimedOccurrence(DEFAULT_POLICY, runId, scheduledFor, { bin: process.execPath, args: [stub, mode] });
  const rows = await db.query('SELECT * FROM scheduler_occurrences WHERE job_key = ? AND scheduled_for = ?', ['gmail-intake', scheduledFor]);
  return { claimed, rows };
}

try {
  const cases = [
    ['invalid_grant', 'failed', 10, 'auth_invalid_grant', 'invalid_grant: Token has been expired or revoked.'],
    ['network', 'failed', 13, 'network', 'ENOTFOUND: getaddrinfo ENOTFOUND oauth2.googleapis.com'],
    ['unknown', 'failed', 1, 'unknown', 'unexpected boom'],
    ['silent_exit_10', 'failed', 10, 'auth_invalid_grant', 'gmail-intake exited with code 10'],
    ['stdout_only', 'failed', 1, 'unknown', 'gmail-intake exited with code 1'],
    ['liar', 'failed', 10, 'auth_invalid_grant', 'channel says network'],
    ['ok', 'completed', 0, null, null],
  ];
  const labels = {
    invalid_grant: 'simulated invalid_grant -> exactly ONE failed row with auth_invalid_grant + original cause',
    network: 'simulated network failure -> failed row with class network + cause',
    unknown: 'plain exit 1 with a reported cause -> class unknown + cause',
    silent_exit_10: 'class comes from the exit code even if the channel is empty; message is a generic text naming the code (no fabricated cause)',
    stdout_only: 'invalid_grant text on stdout/stderr is NOT scraped: exit 1 stays unknown with the generic message',
    liar: 'exit code is authoritative for the class when the channel disagrees (message kept)',
    ok: 'a successful run is completed with NULL failure_class and NULL error_message',
  };
  for (const [mode, status, exit, cls, msg] of cases) {
    const { claimed, rows } = await runCase(mode);
    const r = rows[0];
    const good =
      claimed === true && rows.length === 1 && r.status === status && r.exit_code === exit && r.failure_class === cls && r.error_message === msg;
    if (good) pass(labels[mode]);
    else fail(`${mode}: ${JSON.stringify({ claimed, count: rows.length, row: r })}`);
  }

  // The channel temp dir is cleaned up after every run.
  const leftovers = readdirSync(dir).filter((f) => f.startsWith('gmail-intake-failure-'));
  if (leftovers.length === 0) pass('the per-run failure channel directory is removed after the run');
  else fail(`leftover channel dirs created by this test: ${leftovers.join(', ')}`);

  // runIntakeOnce reports no failure for exit 0.
  const ok = await runIntakeOnce(DEFAULT_POLICY, 'stub-ok-direct', { bin: process.execPath, args: [stub, 'ok'] });
  if (ok.exitCode === 0 && ok.failure === undefined) pass('runIntakeOnce returns {exitCode: 0} with no failure on success');
  else fail(`unexpected result for success: ${JSON.stringify(ok)}`);

  // Real child through the tsx wrapper (sandbox DB/key via inherited env, no token
  // stored): proves the channel survives tsx and main() reports missing credentials.
  await db.exec("UPDATE runtime_modules SET desired = 'on' WHERE module_key = 'gmail-intake'");
  const real = await runIntakeOnce(DEFAULT_POLICY, 'stub-real-child');
  if (real.exitCode === 11 && real.failure?.class === 'auth_missing_credentials' && /No Gmail token in SecretStore/.test(real.failure.message)) {
    pass('the real intake child (via tsx) exits 11 and delivers the missing-credentials cause through the channel');
  } else {
    fail(`real child result: ${JSON.stringify(real)}`);
  }
} finally {
  await db.close();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
}
