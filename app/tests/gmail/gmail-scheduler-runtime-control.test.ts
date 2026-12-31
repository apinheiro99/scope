// tests/gmail/gmail-scheduler-runtime-control.test.ts — Taiga SCOPE Story #749 / Task #756 (ADR-0075 shape B): Gmail Intake on the SAME shared
// occurrence-scheduler pattern validated for Ranking (#755). Part 1 drives the shared helper with the real occurrence store and
// executeClaimedOccurrence against a STUB child (no Gmail, no OAuth, no network): no-new-claim after a Stop, an in-flight intake that finishes,
// idle/stopped release and resume. Part 2 runs the REAL scheduler process against a throw-away DB with the job off, so the real intake child
// is never started. Gmail behavior, OAuth semantics, parsing and dedup are not under test and not changed.
// Sandbox only (temp DB, temp logs, throw-away master key path). Run: node tests/gmail/gmail-scheduler-runtime-control.test.ts
import { pass, fail, ROOT, rmSync } from '../helpers.mjs';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const keys = ['SCOPE_DB', 'SCOPE_TRACKER_DB', 'SCOPE_MASTER_KEY_PATH', 'SCOPE_LOG_DIR'];
const savedEnv = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
const dir = mkdtempSync(join(tmpdir(), 'gmail-sched-rc-'));
const dbPath = join(dir, 'scope-test');
process.env.SCOPE_DB = dbPath;
process.env.SCOPE_TRACKER_DB = dbPath;
process.env.SCOPE_LOG_DIR = join(dir, 'logs');
process.env.SCOPE_MASTER_KEY_PATH = join(dir, '.master-key');

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const href = (...p: string[]) => pathToFileURL(join(ROOT, ...p)).href;
const { DbDriver } = await import(href('src', 'db', 'driver.ts'));
const { claimOccurrence } = await import(href('lib', 'scheduler-occurrence-store.ts'));
const { executeClaimedOccurrence } = await import(href('src', 'gmail-intake-scheduler.ts'));
const { DEFAULT_POLICY } = await import(href('src', 'logger.ts'));
const rcl = await import(href('src', 'runtime-control', 'index.ts'));

const T = (m: number) => `2026-10-17T17:${String(m).padStart(2, '0')}:00.000Z`;
const children: import('node:child_process').ChildProcess[] = [];

try {
  const db = new DbDriver(dbPath);
  let fence = false;
  const rc = rcl.createSchedulerRuntimeControl({ moduleKey: 'gmail-intake', dbPath, fenceActive: () => fence, heartbeatMs: 60_000, admissionPollMs: 100 });
  const occ = async () => db.query('SELECT scheduled_for, status, exit_code FROM scheduler_occurrences WHERE job_key = ? ORDER BY scheduled_for', ['gmail-intake']);
  const claim = async (at: string) => {
    const admission = rc.claimAdmission();
    if (!admission) return false;
    return claimOccurrence(db, { jobKey: 'gmail-intake', scheduledFor: at, runId: `g-${at}`, admission });
  };
  // A stub intake child that runs until it is told to finish; it plays the role of the in-flight Gmail intake.
  const go = join(dir, 'go');
  const stub = join(dir, 'stub-intake.mjs');
  writeFileSync(stub, `import { existsSync } from 'node:fs';
const go = process.argv[2];
const t = setInterval(() => { if (existsSync(go)) { clearInterval(t); process.exitCode = 0; } }, 50);`);

  console.log('\nno new claim after a Stop (atomic)');
  check((await rcl.getModule(db, 'gmail-intake'))?.desired === 'off', '(precondition) gmail-intake is seeded off on a fresh database');
  check((await claim(T(1))) === false && (await occ()).length === 0, 'desired off: no claim, no occurrence row');
  await rcl.setDesired(db, 'gmail-intake', 'on', 'operator');
  await rc.admit();
  await rcl.setDesired(db, 'gmail-intake', 'off', 'operator'); // Stop between the tick's admission read and its claim
  check((await claim(T(2))) === false && (await occ()).length === 0, 'Stop between the admission read and the claim refuses the claim atomically');
  await rcl.setDesired(db, 'gmail-intake', 'on', 'operator');
  check((await claim(T(3))) === true && (await claim(T(3))) === false && (await occ()).length === 1, 'admitted: one claim; a repeated tick on the same due instant never claims twice');

  console.log('\nin-flight intake finishes after a Stop');
  await rc.admit();
  const token = rc.beginOccurrence(T(3));
  let childPid: number | undefined;
  const running = executeClaimedOccurrence(DEFAULT_POLICY, 'g-run', T(3), { bin: process.execPath, args: [stub, go] }, 30_000, {
    onSpawn: (pid: number | undefined) => { childPid = pid; rc.trackChild(pid); },
  });
  for (let i = 0; i < 100 && !childPid; i++) await sleep(20);
  await rc.report();
  let m = await rcl.getModule(db, 'gmail-intake');
  check(!!childPid && m?.inFlight === 1 && m.resources.some((r: { kind: string }) => r.kind === 'child_process'), 'the claimed intake is in-flight work and its child is a tracked resource');
  await rc.admit();
  await rc.report();
  check((await rcl.getModule(db, 'gmail-intake'))?.reportedOperational === 'running', 'admitted + work: running');
  await rcl.setDesired(db, 'gmail-intake', 'off', 'operator'); // Stop mid-run
  await rc.admit();
  await rc.report();
  m = await rcl.getModule(db, 'gmail-intake');
  check(m?.reportedOperational === 'draining' && m.inFlight === 1 && m.admission === 'locked', 'Stop during the run: draining, the intake is still in flight');
  check((await occ())[0].status === 'running', 'the in-flight occurrence row is untouched by the Stop');
  check((await claim(T(4))) === false && (await occ()).length === 1, 'the NEXT claim is blocked while the intake runs');
  writeFileSync(go, 'done');
  await running;
  rc.releaseChild(childPid);
  rc.endOccurrence(token);
  await rc.report();
  const done = (await occ())[0];
  check(done.status === 'completed' && done.exit_code === 0, 'the in-flight intake completed normally (status completed, exit 0)');
  m = await rcl.getModule(db, 'gmail-intake');
  check(m?.reportedOperational === 'stopped' && m.inFlight === 0 && !m.resources.some((r: { kind: string }) => r.kind === 'child_process'), 'child gone + locked: stopped, no child process or work left');

  console.log('\nidle and safe resume');
  {
    // a tick with nothing to do is settled in one call (it must not read `starting` until the next tick, which can be hours away)
    const fresh = rcl.createSchedulerRuntimeControl({ moduleKey: 'gmail-intake', dbPath, fenceActive: () => false, heartbeatMs: 60_000 });
    await rcl.setDesired(db, 'gmail-intake', 'off', 'operator');
    await fresh.settle();
    check((await rcl.getModule(db, 'gmail-intake'))?.reportedOperational === 'stopped', 'settle(): a locked scheduler converges to stopped in one call');
    await rcl.setDesired(db, 'gmail-intake', 'on', 'operator');
    const booted = rcl.createSchedulerRuntimeControl({ moduleKey: 'gmail-intake', dbPath, fenceActive: () => false, heartbeatMs: 60_000 });
    await booted.settle();
    check((await rcl.getModule(db, 'gmail-intake'))?.reportedOperational === 'idle', 'settle(): the first tick after boot with nothing to do reports idle, not starting');
  }

  await rcl.setDesired(db, 'gmail-intake', 'on', 'operator');
  await rc.admit();
  await rc.report();
  await rc.report();
  m = await rcl.getModule(db, 'gmail-intake');
  check(m?.reportedOperational === 'idle' && m.inFlight === 0 && m.admission === 'open', 'desired on + no work: idle, admission open');
  check((await claim(T(5))) === true, 'resume: the next due instant is claimed again');

  console.log('\nmaintenance fence');
  fence = true;
  check((await rc.admit()).reasons.includes('maintenance') && rc.claimAdmission() === null, 'fence: admission locked (maintenance); the claim predicate is null before any SQL');
  const hb = (await db.query("SELECT heartbeat_at FROM runtime_module_state WHERE module_key = 'gmail-intake'"))[0].heartbeat_at;
  await sleep(20);
  await rc.report();
  await rc.client.heartbeat();
  check((await db.query("SELECT heartbeat_at FROM runtime_module_state WHERE module_key = 'gmail-intake'"))[0].heartbeat_at === hb, 'fenced and idle: report/heartbeat write nothing');
  fence = false;

  console.log('\nreal gmail-intake-scheduler process (job off: the real intake child is never started)');
  const file2 = join(dir, 'proc.db');
  const d2 = new DbDriver(file2);
  const child = spawn(process.execPath, ['src/gmail-intake-scheduler.ts'], {
    cwd: ROOT, env: { ...process.env, SCOPE_DB: file2, SCOPE_TRACKER_DB: file2, SCOPE_BACKUP_DIR: join(dir, 'bk') }, stdio: 'ignore' });
  children.push(child);
  let stopped = false;
  for (let i = 0; i < 160 && !stopped; i++) { stopped = (await rcl.getModule(d2, 'gmail-intake'))?.reportedOperational === 'stopped'; if (!stopped) await sleep(250); }
  check(stopped, 'job off: the scheduler process starts, claims nothing and reports stopped');
  check((await d2.query('SELECT 1 FROM scheduler_occurrences')).length === 0, 'no occurrence was claimed and no intake child was spawned');
  const view = await rcl.getModule(d2, 'gmail-intake');
  check(view?.inFlight === 0 && view.resources.every((r: { kind: string }) => r.kind === 'timer'), 'stopped report: nothing in flight, only the heartbeat timer is owned');
  check(view?.resources.every((r: { kind: string }) => r.kind === 'timer'), 'stopped: the PostgreSQL-backed scheduler owns no database resource between ticks');
  child.kill('SIGTERM');
  await new Promise((r) => { child.on('exit', r); setTimeout(r, 10_000); });
  await d2.close();
  await db.close();
} finally {
  for (const c of children) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
  for (const k of keys) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  rmSync(dir, { recursive: true, force: true });
}
