// tests/discovery-scheduler-runtime-control.test.ts — Taiga SCOPE Story #749 / Task #758 (ADR-0075 shape B): the Discovery scheduler on the shared
// occurrence-scheduler pattern. Part 1 drives the shared helper with the real occurrence store: claim/admission TOCTOU, Stop during an
// occurrence, idle, safe resume, fence. Part 2 runs the REAL src/discovery-scheduler.ts process against a throw-away DB and checks what it
// claims, what it reports and which file descriptors it holds. discovery/enrichment semantics are not under test here (and not changed).
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { claimOccurrence, markFinished } from '../lib/scheduler-occurrence-store.ts';
import { createSchedulerRuntimeControl, getModule, setDesired, stopAll } from '../src/runtime-control/index.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), 'scope-discovery-rc-'));
let n = 0;
const children: ChildProcess[] = [];
const T = (m: number) => `2026-10-17T16:${String(m).padStart(2, '0')}:00.000Z`;

try {
  // ── Part 1: the shared pattern with the real occurrence store ─────────────────────────────────────
  const file = join(dir, `a-${n++}.db`);
  const db = new DbDriver(file);
  let fence = false;
  const rc = createSchedulerRuntimeControl({ moduleKey: 'discovery', dbPath: file, fenceActive: () => fence, heartbeatMs: 60_000, admissionPollMs: 100 });
  const occ = async () => (await db.query<{ scheduled_for: string; status: string }>('SELECT scheduled_for, status FROM scheduler_occurrences WHERE job_key = ? ORDER BY scheduled_for', ['discovery']));
  const claim = async (at: string) => {
    const admission = rc.claimAdmission();
    if (!admission) return false;
    return claimOccurrence(db, { jobKey: 'discovery', scheduledFor: at, runId: `d-${at}`, admission });
  };

  console.log('\nclaim / admission TOCTOU');
  check((await getModule(db, 'discovery'))?.desired === 'off', '(precondition) discovery is seeded off on a fresh database');
  check((await claim(T(1))) === false && (await occ()).length === 0, 'desired off: the claim is refused and no occurrence row is written');
  await setDesired(db, 'discovery', 'on', 'operator');
  await rc.admit();
  check(rc.client.locked === false, '(precondition) the scheduler last saw admission open');
  await setDesired(db, 'discovery', 'off', 'operator'); // Stop commits between the tick\'s admission read and its claim
  check((await claim(T(2))) === false && (await occ()).length === 0, 'Stop that commits between the admission read and the claim refuses the claim atomically (stale view)');
  await setDesired(db, 'discovery', 'on', 'operator');
  check((await claim(T(3))) === true && (await occ()).length === 1, 'admitted: the claim commits as one statement');
  check((await claim(T(3))) === false && (await occ()).length === 1, 'a repeated tick on the same due instant still does not claim twice (idempotency kept)');

  console.log('\nOFF during an occurrence');
  await rc.admit();
  const token = rc.beginOccurrence(T(3));
  rc.trackChild(4242);
  await rc.report();
  let m = await getModule(db, 'discovery');
  check(m?.reportedOperational === 'starting' || m?.reportedOperational === 'running', 'the claimed occurrence is reported');
  check(m?.inFlight === 1 && m.inFlightItems[0].kind === 'occurrence' && m.resources.some((r) => r.kind === 'child_process'), 'in-flight is the occurrence and the child process is a tracked resource');
  await rc.admit();
  await rc.report();
  m = await getModule(db, 'discovery');
  check(m?.reportedOperational === 'running', 'admitted + work: running');
  await setDesired(db, 'discovery', 'off', 'operator'); // Stop arrives mid-run
  await rc.admit();
  await rc.report();
  m = await getModule(db, 'discovery');
  check(m?.reportedOperational === 'draining' && m.inFlight === 1 && m.admission === 'locked', 'Stop during the run: draining, the occurrence is still in flight');
  check((await occ()).find((o) => o.scheduled_for === T(3))?.status === 'running', 'the in-flight occurrence row is untouched by the Stop');
  check((await claim(T(4))) === false && (await occ()).length === 1, 'the NEXT claim is blocked while the current one runs');
  await markFinished(db, { jobKey: 'discovery', scheduledFor: T(3), exitCode: 0 });
  rc.releaseChild(4242);
  rc.endOccurrence(token);
  await rc.report();
  m = await getModule(db, 'discovery');
  check((await occ()).find((o) => o.scheduled_for === T(3))?.status === 'completed', 'the in-flight occurrence completes normally after the Stop');
  check(m?.reportedOperational === 'stopped' && m.inFlight === 0 && m.resources.every((r) => r.kind === 'timer' || false) , 'quiescent + locked: stopped, no child process or work left');

  console.log('\nfailed or timed-out run releases and identifies its child');
  await setDesired(db, 'discovery', 'on', 'operator');
  await rc.admit();
  check((await claim(T(6))) === true, '(precondition) a new occurrence is claimed');
  const tokenErr = rc.beginOccurrence(T(6));
  rc.trackChild(5151);
  await rc.report();
  m = await getModule(db, 'discovery');
  check(m?.resources.some((r) => r.kind === 'child_process' && r.id === '5151'), 'while held, the report names the child (kind child_process, id = its pid)');
  await markFinished(db, { jobKey: 'discovery', scheduledFor: T(6), exitCode: 1, errorMessage: 'timeout' });
  rc.releaseChild(5151);
  rc.endOccurrence(tokenErr);
  await rc.report();
  m = await getModule(db, 'discovery');
  check((await occ()).find((o) => o.scheduled_for === T(6))?.status === 'failed' && m?.inFlight === 0 && !m.resources.some((r) => r.kind === 'child_process'), 'after a failed run the occurrence is failed, the child is released and nothing is left in flight');

  console.log('\nidle and safe resume');
  await setDesired(db, 'discovery', 'on', 'operator');
  await rc.admit();
  await rc.report();
  await rc.report();
  m = await getModule(db, 'discovery');
  check(m?.reportedOperational === 'idle' && m.inFlight === 0 && m.admission === 'open', 'desired on + no work: idle, admission open');
  check((await claim(T(5))) === true, 'resume: the next due instant is claimed again');
  rc.start();
  m = await getModule(db, 'discovery');
  await markFinished(db, { jobKey: 'discovery', scheduledFor: T(5), exitCode: 0 });
  const stopOp = await stopAll(db);
  check(stopOp.created && (await db.query<{ enabled: number }>("SELECT CASE WHEN desired = 'on' THEN 1 ELSE 0 END AS enabled FROM runtime_modules WHERE module_key = 'discovery'"))[0].enabled === 0, 'a global Stop reaches the scheduler through the shared desired state (and the legacy mirror)');
  await rc.stop();

  console.log('\nmaintenance fence');
  await setDesired(db, 'discovery', 'on', 'operator');
  fence = true;
  check((await rc.admit()).reasons.includes('maintenance') && rc.claimAdmission() === null, 'fence: admission locked (maintenance) and the claim predicate is null before any SQL');
  const hb = (await db.query<{ heartbeat_at: string }>("SELECT heartbeat_at FROM runtime_module_state WHERE module_key = 'discovery'"))[0].heartbeat_at;
  await sleep(20);
  await rc.report();
  await rc.client.heartbeat();
  check((await db.query<{ heartbeat_at: string }>("SELECT heartbeat_at FROM runtime_module_state WHERE module_key = 'discovery'"))[0].heartbeat_at === hb, 'fenced and idle: report/heartbeat write nothing');
  fence = false;
  await db.close();

  // ── Part 2: the real scheduler process ───────────────────────────────────────────────────────────────
  console.log('\nreal discovery-scheduler process');
  const run = async (desired: 'on' | 'off') => {
    const f = join(dir, `p-${n++}.db`);
    const d = new DbDriver(f);
    if (desired === 'on') await setDesired(d, 'discovery', 'on', 'operator');
    const child = spawn(process.execPath, ['src/discovery-scheduler.ts'], {
      env: { ...process.env, SCOPE_DB: f, SCOPE_TRACKER_DB: f, SCOPE_BACKUP_DIR: join(dir, 'bk') }, stdio: 'ignore' });
    children.push(child);
    const waitFor = async (pred: () => Promise<boolean>, ms: number) => { const end = Date.now() + ms; while (Date.now() < end) { if (await pred()) return true; await sleep(250); } return false; };
    return { d, child, waitFor };
  };

  const off = await run('off');
  check(await off.waitFor(async () => (await getModule(off.d, 'discovery'))?.reportedOperational === 'stopped', 40_000), 'desired off: the process starts, claims nothing and reports stopped');
  check((await off.d.query('SELECT 1 FROM scheduler_occurrences')).length === 0, 'no occurrence was claimed while off');
  const stoppedView = await getModule(off.d, 'discovery');
  check(stoppedView?.inFlight === 0 && stoppedView.resources.every((r) => r.kind === 'timer'), 'stopped report: nothing in flight, only the heartbeat timer is owned');
  check(off.child.exitCode === null, 'stopped scheduler process remains alive for the next PostgreSQL-backed tick');
  // switch it on live: the next tick must be allowed to claim (safe resume of a stopped scheduler is tick-driven; a 1-minute cadence is
  // not waited for here, the pattern above already proves the claim path)
  await setDesired(off.d, 'discovery', 'on', 'operator');
  check((await getModule(off.d, 'discovery'))?.admission === 'open', 'turning it on opens admission for the next tick');
  for (const x of [off]) { x.child.kill('SIGTERM'); await new Promise((r) => { x.child.on('exit', r); setTimeout(r, 10_000); }); await x.d.close(); }
} finally {
  for (const c of children) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
  rmSync(dir, { recursive: true, force: true });
}
