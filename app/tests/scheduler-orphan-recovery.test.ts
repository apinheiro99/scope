// tests/scheduler-orphan-recovery.test.ts — Taiga SCOPE Story #801 / Task #803 (Issue #798): crash between claimOccurrence and markFinished.
// Reproduces the crash deterministically on a throw-away DB (no live DB) and proves the ONE shared recovery: a dead scheduler's occurrence is
// settled explicitly as failed (never completed, never deleted), a live one is never touched, identity/idempotence of the claim is intact, and
// all four remaining occurrence schedulers use the same mechanism.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync, ROOT } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { claimOccurrence, markFinished, recoverOrphanedOccurrences, ORPHANED_OCCURRENCE_MESSAGE } from '../lib/scheduler-occurrence-store.ts';
import { createSchedulerRuntimeControl, occurrenceIsLive, reportState } from '../src/runtime-control/index.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-orphan-'));
const ENV_KEYS = ['SCOPE_TRACKER', 'SCOPE_TRACKER_DB', 'SCOPE_DB'] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
process.env.SCOPE_TRACKER = join(dir, 'applications.md');
process.env.SCOPE_TRACKER_DB = join(dir, 'tracker.db');
process.env.SCOPE_DB = join(dir, 'scope-test');
const JOBS = ['gmail-intake', 'scan', 'rank', 'discovery'] as const;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const T = (m: number) => `2026-10-21T10:${String(m).padStart(2, '0')}:00.000Z`;

try {
  const file = join(dir, 'o.db');
  const db = new DbDriver(file);
  const row = async (job: string, at: string) => (await db.query<Record<string, unknown>>('SELECT * FROM scheduler_occurrences WHERE job_key = ? AND scheduled_for = ?', [job, at]))[0];

  console.log('\ncrash after claim, before finish');
  check(await claimOccurrence(db, { jobKey: 'rank', scheduledFor: T(1), runId: 'run-crash' }), 'the occurrence is claimed (running)');
  // the scheduler dies here: markFinished is never called
  check((await row('rank', T(1))).status === 'running', 'reproduced: the dead scheduler leaves the occurrence running');
  check((await recoverOrphanedOccurrences(db, { jobKey: 'rank', isLive: () => true })).length === 0 && (await row('rank', T(1))).status === 'running', 'a live occurrence is never touched');
  const rec = await recoverOrphanedOccurrences(db, { jobKey: 'rank', isLive: () => false, now: new Date('2026-10-21T10:30:00.000Z') });
  const after = await row('rank', T(1));
  check(rec.length === 1 && rec[0].runId === 'run-crash' && after.status === 'failed' && after.exit_code === null && after.error_message === ORPHANED_OCCURRENCE_MESSAGE && after.finished_at !== null && typeof after.duration_ms === 'number', 'a dead occurrence is settled explicitly: failed, no invented exit code, reason stored, finished and timed');
  check(after.run_id === 'run-crash' && after.scheduled_for === T(1), 'its identity (job_key, scheduled_for, run_id) is kept');
  check(!(await claimOccurrence(db, { jobKey: 'rank', scheduledFor: T(1), runId: 'run-again' })), 'the unique claim still refuses a second execution of that due instant');
  check((await recoverOrphanedOccurrences(db, { jobKey: 'rank', isLive: () => false })).length === 0, 'recovery is idempotent: a second pass changes nothing');
  await claimOccurrence(db, { jobKey: 'rank', scheduledFor: T(2), runId: 'run-ok' });
  await markFinished(db, { jobKey: 'rank', scheduledFor: T(2), exitCode: 0 });
  check((await row('rank', T(2))).status === 'completed' && (await recoverOrphanedOccurrences(db, { jobKey: 'rank', isLive: () => false })).length === 0, 'a finished occurrence is never recovered and success is never rewritten');
  await claimOccurrence(db, { jobKey: 'scan', scheduledFor: T(3), runId: 'other-job' });
  await recoverOrphanedOccurrences(db, { jobKey: 'rank', isLive: () => false });
  check((await row('scan', T(3))).status === 'running', 'recovery is scoped to its own job');
  await db.exec("DELETE FROM scheduler_occurrences WHERE job_key = 'scan'");

  console.log('\nliveness decision (process evidence before timestamps)');
  const now = new Date('2026-10-21T12:00:00.000Z');
  const booted = new Date('2026-10-21T11:59:00.000Z');
  const base = { reportedPid: null, childPids: [], ownPid: 100, bootedAt: booted, now, graceMs: 120_000 };
  const claimed = (iso: string) => ({ scheduledFor: T(9), runId: 'x', startedAt: iso });
  check(occurrenceIsLive(claimed('2026-10-21T09:00:00.000Z'), { ...base, reportedPid: 200, isAlive: (p) => p === 200 }), 'another live scheduler process that reported the work => live, however old the row is');
  check(occurrenceIsLive(claimed('2026-10-21T09:00:00.000Z'), { ...base, childPids: [300], isAlive: (p) => p === 300 }), 'a live child process of the occurrence => live');
  check(!occurrenceIsLive(claimed('2026-10-21T09:00:00.000Z'), { ...base, reportedPid: 200, childPids: [300], isAlive: () => false }), 'dead reporter and dead child, claimed before this process booted => orphan');
  check(!occurrenceIsLive(claimed('2026-10-21T09:00:00.000Z'), { ...base, reportedPid: 100, isAlive: () => true }), 'this process is never evidence for a claim from its previous life (pid reuse)');
  check(occurrenceIsLive(claimed('2026-10-21T11:59:30.000Z'), base), 'a claim made after boot and inside the grace is this process\'s own claim not yet reported => live');
  check(!occurrenceIsLive(claimed('2026-10-21T11:59:30.000Z'), { ...base, now: new Date('2026-10-21T12:05:00.000Z') }), 'the same claim long past the grace with no in-flight work => orphan');
  check(!occurrenceIsLive({ scheduledFor: T(9), runId: 'x', startedAt: null }, base), 'a row with no start time cannot be proven live');

  console.log('\nshared mechanism through runtime control, for every remaining occurrence scheduler');
  for (const job of JOBS) {
    const rc = createSchedulerRuntimeControl({ moduleKey: job, dbPath: file, heartbeatMs: 60_000 });
    await claimOccurrence(db, { jobKey: job, scheduledFor: T(10), runId: `crash-${job}` });
    // the claim belongs to a previous life of the scheduler: it was made before this process booted
    await db.exec("UPDATE scheduler_occurrences SET started_at = '2026-10-01T00:00:00.000Z' WHERE job_key = ? AND scheduled_for = ?", [job, T(10)]);
    const alive = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    await reportState(db, { moduleKey: job, operational: 'running', inFlight: 1, inFlightItems: [{ kind: 'occurrence', id: T(10) }], resources: [{ kind: 'child_process', id: String(alive.pid), heldSince: T(10), releasable: false }], pid: alive.pid!, observedAt: new Date() });
    check((await rc.recoverOrphans(job)).length === 0 && (await row(job, T(10))).status === 'running', `${job}: the claiming process is alive => its occurrence is left running`);
    alive.kill('SIGKILL');
    await new Promise((r) => alive.once('exit', r));
    const recovered = await rc.recoverOrphans(job);
    check(recovered.length === 1 && (await row(job, T(10))).status === 'failed' && (await row(job, T(10))).error_message === ORPHANED_OCCURRENCE_MESSAGE, `${job}: after the claiming process dies the occurrence is recovered as failed`);
  }
  let fence = true;
  const fenced = createSchedulerRuntimeControl({ moduleKey: 'rank', dbPath: file, heartbeatMs: 60_000, fenceActive: () => fence });
  await claimOccurrence(db, { jobKey: 'rank', scheduledFor: T(20), runId: 'during-fence' });
  await db.exec("UPDATE scheduler_occurrences SET started_at = '2026-10-01T00:00:00.000Z' WHERE scheduled_for = ?", [T(20)]);
  check((await fenced.recoverOrphans('rank')).length === 0 && (await row('rank', T(20))).status === 'running', 'while the maintenance fence is up recovery opens no DB and changes nothing');
  fence = false;
  check((await fenced.recoverOrphans('rank')).length === 1, 'and runs on the next tick once the fence is down');
  fenced.client.beginWork({ kind: 'occurrence', id: T(21) });
  await claimOccurrence(db, { jobKey: 'rank', scheduledFor: T(21), runId: 'in-flight' });
  await db.exec("UPDATE scheduler_occurrences SET started_at = '2026-10-01T00:00:00.000Z' WHERE scheduled_for = ?", [T(21)]);
  check((await fenced.recoverOrphans('rank')).length === 0 && (await row('rank', T(21))).status === 'running', 'a scheduler with work in flight never recovers over it');

  console.log('\nrecovery failure is never read as "no orphans" (fail closed, visible, retried)');
  for (const job of JOBS) {
    const rc = createSchedulerRuntimeControl({ moduleKey: job, dbPath: file, heartbeatMs: 60_000 });
    await claimOccurrence(db, { jobKey: job, scheduledFor: T(30), runId: `stuck-${job}` });
    await db.exec("UPDATE scheduler_occurrences SET started_at = '2026-10-01T00:00:00.000Z' WHERE job_key = ? AND scheduled_for = ?", [job, T(30)]);
    const before = JSON.stringify(await row(job, T(30)));
    await db.exec('ALTER TABLE runtime_module_state RENAME TO runtime_module_state_broken'); // injected recovery failure
    const events: { kind: string; message?: string }[] = [];
    const decision = await rc.admitAfterRecovery(job, (e) => events.push(e as never));
    await db.exec('ALTER TABLE runtime_module_state_broken RENAME TO runtime_module_state');
    check(decision === null, `${job}: a recovery failure admits nothing this tick (no new occurrence can be claimed)`);
    check(events.length === 1 && events[0].kind === 'recovery_failed' && !!events[0].message && rc.client.errorCode === 'occurrence_recovery_failed', `${job}: the failure is visible to the scheduler log callback and published as the module error`);
    check(JSON.stringify(await row(job, T(30))) === before, `${job}: the existing running row is not mutated or fabricated by the failed attempt`);
    const later = await rc.admitAfterRecovery(job, (e) => events.push(e as never));
    check(later !== null && events.some((e) => e.kind === 'recovered') && (await row(job, T(30))).status === 'failed' && rc.client.errorCode === null, `${job}: the next successful tick recovers it normally, admits, and clears the error`);
  }

  console.log('\nevery occurrence scheduler calls the same recovery before admission');
  for (const f of ['gmail-intake-scheduler', 'scan-scheduler', 'rank-scheduler', 'discovery-scheduler']) {
    const src = readFileSync(join(ROOT, 'src', `${f}.ts`), 'utf8');
    check(/rc\.admitAfterRecovery\(JOB_KEY/.test(src) && !/rc\.admitOrDeny\(\)/.test(src) && !/recoverOrphans\([^)]*\)\.catch/.test(src) && /occurrence\.recovery_failed/.test(src), `${f}: the tick goes through rc.admitAfterRecovery (recovery before admission), logs recovery failure, and never swallows it`);
  }
  await db.close();
} finally {
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  rmSync(dir, { recursive: true, force: true });
}
