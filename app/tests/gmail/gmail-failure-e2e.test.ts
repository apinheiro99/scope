// tests/gmail/gmail-failure-e2e.test.ts — end-to-end proof of the structured Gmail
// failure diagnosis across every layer (Taiga SCOPE Story #41 / Task #52):
//   intake child (stub / real) -> scheduler -> scheduler_occurrences row
//   -> GET /schedulers (observability API bound to the SAME temp DB)
//   -> web Health derivation (buildHealthIssues).
//
// Sandbox only: temp PostgreSQL DB, temp master key, temp log dir; no Google, no
// secret, no service, and never app/PostgreSQL test database (the suite runner also hashes
// the operational DB before/after every discovered suite).
//
// Run: node tests/run-suites.ts --only gmail/gmail-failure-e2e

import { pass, fail, ROOT, rmSync } from '../helpers.mjs';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';

const ENV_KEYS = ['SCOPE_DB', 'SCOPE_MASTER_KEY_PATH', 'SCOPE_LOG_DIR'];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const dir = mkdtempSync(join(tmpdir(), 'gmail-failure-e2e-'));
const dbPath = join(dir, 'scope-test');
process.env.SCOPE_DB = dbPath;
process.env.SCOPE_MASTER_KEY_PATH = join(dir, '.master-key');
process.env.SCOPE_LOG_DIR = join(dir, 'logs');

const href = (...p: string[]) => pathToFileURL(join(ROOT, ...p)).href;
const { DbDriver } = await import(href('src', 'db', 'driver.ts'));
const { claimOccurrence } = await import(href('lib', 'scheduler-occurrence-store.ts'));
const { executeClaimedOccurrence } = await import(href('src', 'gmail-intake-scheduler.ts'));
const { DEFAULT_POLICY } = await import(href('src', 'logger.ts'));
const { buildServer } = await import(href('src', 'observability-api', 'server.ts'));
const { getDriver, resetDbForTests } = await import(href('src', 'observability-api', 'db.ts'));
const { buildHealthIssues, DIAGNOSIS_LABELS } = await import(href('src', 'lib', 'operational', 'health-issues.ts'));

// Stub child: reports like src/gmail-failure-channel.ts's writeFailureDetail.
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
  return 0;
}
process.exitCode = run();
`,
);

resetDbForTests();
const db = new DbDriver(dbPath);
await db.exec("UPDATE runtime_modules SET desired = 'on' WHERE module_key = 'gmail-intake'");
const app = buildServer();

type Case = { name: string; run: (runId: string, scheduledFor: string) => Promise<void>; status: string; exitCode: number; cls: string; cause: RegExp; diagnosis: string; title: string; renew: boolean };
const stubRun = (mode: string) => (runId: string, scheduledFor: string) =>
  executeClaimedOccurrence(DEFAULT_POLICY, runId, scheduledFor, { bin: process.execPath, args: [stub, mode] });

const cases: Case[] = [
  { name: 'invalid_grant', run: stubRun('invalid_grant'), status: 'failed', exitCode: 10, cls: 'auth_invalid_grant', cause: /^invalid_grant: Token has been expired or revoked\.$/, diagnosis: DIAGNOSIS_LABELS.emailAuth, title: 'Email intake authentication failed', renew: true },
  { name: 'network', run: stubRun('network'), status: 'failed', exitCode: 13, cls: 'network', cause: /ENOTFOUND/, diagnosis: DIAGNOSIS_LABELS.providerUnreachable, title: 'Email intake could not reach Gmail', renew: false },
  { name: 'unknown', run: stubRun('unknown'), status: 'failed', exitCode: 1, cls: 'unknown', cause: /^unexpected boom$/, diagnosis: DIAGNOSIS_LABELS.notIdentified, title: 'Email intake failed', renew: true },
  // The REAL intake child through tsx, sandbox DB/key, no token stored.
  { name: 'missing credentials (real child)', run: (runId, scheduledFor) => executeClaimedOccurrence(DEFAULT_POLICY, runId, scheduledFor), status: 'failed', exitCode: 11, cls: 'auth_missing_credentials', cause: /No Gmail token in SecretStore/, diagnosis: DIAGNOSIS_LABELS.emailAuth, title: 'Email intake authentication failed', renew: true },
];

const evidence: Record<string, unknown>[] = [];
try {
  let n = 0;
  for (const c of cases) {
    // Each case runs against a clean occurrence table so "latest" is unambiguous and the row count is provable.
    await db.exec('DELETE FROM scheduler_occurrences');
    const scheduledFor = new Date(Date.UTC(2026, 9, 6, 15, 0, n++)).toISOString();
    const runId = `e2e-${n}`;
    await claimOccurrence(db, { jobKey: 'gmail-intake', scheduledFor, runId });
    await c.run(runId, scheduledFor);

    const rows = await db.query('SELECT status, exit_code, failure_class, error_message FROM scheduler_occurrences');
    const apiBody = (await app.inject({ method: 'GET', url: '/schedulers' })).json();
    const entry = apiBody.data.schedulers.find((s: any) => s.name === 'gmail-intake');
    const latest = entry.occurrence.latest;
    const issue = buildHealthIssues({ state: 'ok', data: apiBody.data }).find((i: any) => i.id === 'email-intake');

    const rowOk = rows.length === 1 && rows[0].status === c.status && rows[0].exit_code === c.exitCode && rows[0].failure_class === c.cls && c.cause.test(rows[0].error_message);
    const apiOk = latest.failureClass === c.cls && latest.status === c.status && latest.exitCode === c.exitCode && c.cause.test(latest.errorMessage);
    const healthOk = !!issue && issue.diagnosis === c.diagnosis && issue.title === c.title && issue.actions.some((a: any) => /renew/i.test(a.label)) === c.renew;
    evidence.push({ case: c.name, row: rows[0], api: { failureClass: latest.failureClass, status: latest.status, exitCode: latest.exitCode }, health: { title: issue?.title, diagnosis: issue?.diagnosis, matched: issue?.matchedEvidence, renewAction: issue?.actions.some((a: any) => /renew/i.test(a.label)) } });
    if (rowOk && apiOk && healthOk) pass(`${c.name}: one ${c.status} row (class ${c.cls}) -> /schedulers failureClass -> Health "${issue.title}" / ${issue.diagnosis}`);
    else fail(`${c.name}: ${JSON.stringify({ rowOk, apiOk, healthOk, rows, latest, issue: issue && { title: issue.title, diagnosis: issue.diagnosis } })}`);
  }

  // The diagnosis must not depend on any log: the temp log dir is the only place the intake logs could
  // have gone, and the Health derivation never reads a file. Prove the chain still renders with it gone.
  rmSync(join(dir, 'logs'), { recursive: true, force: true });
  const apiBody = (await app.inject({ method: 'GET', url: '/schedulers' })).json();
  const issue = buildHealthIssues({ state: 'ok', data: apiBody.data }).find((i: any) => i.id === 'email-intake');
  if (issue && issue.diagnosis === DIAGNOSIS_LABELS.emailAuth) pass('with every log file deleted the Health diagnosis is unchanged (no log dependency)');
  else fail(`diagnosis changed without logs: ${JSON.stringify(issue)}`);

  console.log('  evidence table (per case: occurrence row / API occurrence.latest / Health issue):');
  for (const e of evidence) console.log('    ' + JSON.stringify(e));
} finally {
  await db.close();
  await app.close?.();
  resetDbForTests();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
}
