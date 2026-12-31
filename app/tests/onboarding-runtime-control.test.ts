// tests/onboarding-runtime-control.test.ts — Taiga SCOPE Story #749 / Task #753 (ADR-0075, shape A): Onboarding on the shared runtime-control
// mechanism. Part 1 drives the real pool in-process against an isolated PostgreSQL schema: Stop/maintenance before and during a pass, claim admission,
// in-flight accounting, resource release. Part 2 runs the REAL orchestrator process against another isolated PostgreSQL schema and verifies
// persisted runtime-control state: idle/stopped own no resources, a maintenance fence suppresses writes, and Start resumes.
// No network, no operational database.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { runPoolPass } from '../src/onboarding-pool.ts';
import { createOnboardingRuntimeControl, ONBOARDING_MODULE } from '../src/onboarding-runtime-control.ts';
import { getModule, setDesired } from '../src/runtime-control/index.ts';
import { acquireOperationLock } from '../src/maintenance/state.ts';
import { setOnboardingWorkerMaxima } from '../src/onboarding-worker-policy.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), 'scope-onb-rc-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const T0 = '2026-10-17T12:00:00.000Z';

try {
  // ── Part 1: the pool with admission ────────────────────────────────────────────────────────────────
  const file = join(dir, 'p.db');
  const db0 = new DbDriver(file);
  await db0.query("UPDATE runtime_settings SET value = value WHERE FALSE"); // no-op: keep the table touched
  await setOnboardingWorkerMaxima(db0, { execution: 1, discovery: 2, heavy: 1, retry: 1 }, T0);
  const post = async (host: string, n: number) => {
    const id = (await enrichPosting(db0, { origin: 'ats', url: `https://${host}/job/${n}`, provider: 'x', company: 'Acme', title: `Role ${n}`, snapshot: snap })).postingId!;
    await db0.query("UPDATE retrieval_retries SET next_retry_at = '2026-10-14T00:00:00.000Z', provider = ? WHERE posting_id = ?", [host, id]);
    return id;
  };
  for (let i = 1; i <= 4; i++) await post(`lane${i}.example.org`, i);

  let fence = false;
  const rc = createOnboardingRuntimeControl({ dbPath: file, fenceActive: () => fence, now: () => new Date(T0) });
  await rc.register();
  const reg = await getModule(db0, ONBOARDING_MODULE);
  check(reg?.desired === 'on' && reg?.shape === 'pool', 'first start registers onboarding as a pool module, desired on');
  await rc.register();
  await setDesired(db0, ONBOARDING_MODULE, 'off', 'operator');
  await rc.register();
  check((await getModule(db0, ONBOARDING_MODULE))?.desired === 'off', 're-registering never rewrites an existing desired state');
  await setDesired(db0, ONBOARDING_MODULE, 'on', 'operator');

  const executed: number[][] = [];
  const mkDeps = (db: DbDriver, hook?: () => Promise<void>) => ({
    db, now: () => new Date(T0), log: () => undefined,
    execute: async (r: { lanes: string[]; postingIds: number[] }) => {
      executed.push(r.postingIds);
      if (hook) await hook();
      await db.query(`DELETE FROM retrieval_retries WHERE posting_id IN (${r.postingIds.map(() => '?').join(',')})`, r.postingIds);
      return { attempted: r.postingIds.length, verified: r.postingIds.length };
    },
  } as never);

  console.log('\nStop before the pass: no dequeue');
  await setDesired(db0, ONBOARDING_MODULE, 'off', 'operator');
  await rc.client.admit();
  check(rc.shouldStop() === true, 'shouldStop is true once admission is locked');
  const p0 = rc.openPassDb();
  const r0 = await runPoolPass(mkDeps(p0), { workerPrefix: 'a', shouldStop: rc.shouldStop, admission: rc.admission, work: rc.work });
  check(executed.length === 0 && r0.lanes.length === 0, 'Stop before a pass: nothing is dequeued or executed');

  console.log('\nclaim admission is race-free (the cached view is stale)');
  // A stale cached view says open while the persisted desired state is off: the claim itself must be refused.
  await setDesired(db0, ONBOARDING_MODULE, 'on', 'operator');
  await rc.client.admit();
  await setDesired(db0, ONBOARDING_MODULE, 'off', 'operator');
  check(rc.shouldStop() === false, '(precondition) the cached view is still open');
  const r1 = await runPoolPass(mkDeps(p0), { workerPrefix: 'b', shouldStop: rc.shouldStop, admission: rc.admission, work: rc.work });
  const claims1 = (await db0.query<{ n: number }>('SELECT COUNT(*) AS n FROM onboarding_lane_claims'))[0].n;
  check(executed.length === 0 && r1.lanes.length > 0 && r1.lanes.every((l) => l.disposition === 'admission_locked'), 'every dequeued item is refused at the claim (admission_locked); nothing executes');
  check(claims1 === 0, 'no lane claim row is left behind');
  check(rc.client.inFlight === 0, 'in-flight accounting returns to zero after refused claims');

  console.log('\nStop during the pass: in-flight finishes, later items are not dequeued');
  await setDesired(db0, ONBOARDING_MODULE, 'on', 'operator');
  await rc.client.admit();
  let seenInFlight = -1;
  let stopped = false;
  const r2 = await runPoolPass(mkDeps(p0, async () => {
    if (!stopped) {
      stopped = true;
      seenInFlight = rc.client.inFlight; // Discovery workers are running
      await setDesired(db0, ONBOARDING_MODULE, 'off', 'operator'); // Stop arrives mid-pass
      await rc.client.admit(); // what the admission watcher does within a second
      await rc.client.report();
    }
  }), { workerPrefix: 'c', shouldStop: rc.shouldStop, admission: rc.admission, work: rc.work });
  // Each worker awaits its own refresh before dequeuing, so the Stop can land after only one of them has dequeued:
  // the invariant is "whatever was dequeued before the Stop finishes, nothing is started after it", not "exactly 2".
  const ran = r2.lanes.filter((l) => l.disposition === 'stepped' || l.disposition === 'executed');
  // An idle Heavy worker helps the Discovery queue (CLASS_SERVICE_ORDER): at most 2 Discovery + 1 Heavy are in flight.
  check(seenInFlight >= 1 && seenInFlight <= 3, 'pool reports each dequeued item as in-flight work (at least the one running the Stop)');
  check(executed.length >= 1 && executed.length === ran.length, 'every item already in flight finished normally and is accounted for');
  check(r2.lanes.length >= 1 && r2.lanes.length <= 3 && !r2.lanes.some((l) => l.disposition === 'error'), 'Stop mid-pass drains only work already admitted; no more than the workers serving Discovery are dequeued and no result errors');
  check(rc.client.inFlight === 0, 'in-flight returns to zero when the pass drains');
  const mid = await getModule(db0, ONBOARDING_MODULE);
  check(mid?.reportedOperational === 'draining' && mid.inFlight >= seenInFlight && mid.inFlight <= 3, 'the mid-pass report showed draining with the true in-flight count');
  check((await db0.query<{ n: number }>('SELECT COUNT(*) AS n FROM onboarding_lane_claims'))[0].n === 0, 'every claim was released');

  console.log('\nidle vs stopped: both release the DB handle, different admission');
  check(rc.passDb !== null && mid!.resources.some((x) => x.kind === 'db_handle'), 'during the pass the DB handle is a tracked, releasable resource');
  await rc.releasePassDb();
  check(rc.passDb === null, 'releasePassDb closes the handle');
  await rc.client.admit();
  await rc.client.report();
  const stoppedView = await getModule(db0, ONBOARDING_MODULE);
  check(stoppedView?.reportedOperational === 'stopped' && stoppedView.resources.length === 0 && stoppedView.admission === 'locked', 'Stop + quiescent: reported stopped, no resources, admission locked');
  await setDesired(db0, ONBOARDING_MODULE, 'on', 'operator');
  await rc.client.admit();
  await rc.client.report();
  await rc.client.report();
  const idleView = await getModule(db0, ONBOARDING_MODULE);
  check(idleView?.reportedOperational === 'idle' && idleView.resources.length === 0 && idleView.admission === 'open', 'ON + no work: reported idle, no resources, admission open');

  console.log('\nrunning state is reported when work starts, not at the next heartbeat');
  for (let i = 1; i <= 2; i++) await post(`fresh${i}.example.org`, 20 + i);
  await setDesired(db0, ONBOARDING_MODULE, 'on', 'operator');
  await rc.client.admit();
  rc.openPassDb();
  let midState: Awaited<ReturnType<typeof getModule>> = null;
  await runPoolPass(mkDeps(rc.passDb!, async () => { await sleep(1600); midState ??= await getModule(db0, ONBOARDING_MODULE); }), { workerPrefix: 'r', shouldStop: rc.shouldStop, admission: rc.admission, work: rc.work });
  check(midState?.reportedOperational === 'running' && (midState?.inFlight ?? 0) >= 1, 'work in flight is reported as running within about a second of the dequeue');
  await rc.releasePassDb();

  console.log('\nIssue #772: a repeated key never orphans an in-flight token (Stop must converge to stopped)');
  const before772 = rc.client.inFlight;
  rc.work.begin('glassdoor.com');
  rc.work.begin('glassdoor.com');
  rc.work.begin('linkedin.com');
  check(rc.client.inFlight === before772 + 3, 'the same lane begun twice counts as two in-flight items');
  rc.work.end('glassdoor.com');
  check(rc.client.inFlight === before772 + 2, 'ending one of the two leaves exactly one for that lane');
  rc.work.end('glassdoor.com');
  rc.work.end('linkedin.com');
  rc.work.end('linkedin.com'); // an unmatched end is ignored, never negative
  check(rc.client.inFlight === before772, 'every begin is matched one-for-one: in-flight returns to its starting value (no stuck draining)');
  await setDesired(db0, ONBOARDING_MODULE, 'off', 'operator');
  await rc.client.admit();
  rc.work.begin('glassdoor.com');
  rc.work.begin('glassdoor.com');
  await rc.client.report();
  check((await getModule(db0, ONBOARDING_MODULE))?.reportedOperational === 'draining', 'Stop with repeated-key work in flight reports draining');
  rc.work.end('glassdoor.com');
  rc.work.end('glassdoor.com');
  await rc.client.report();
  const settled772 = await getModule(db0, ONBOARDING_MODULE);
  check(settled772?.reportedOperational === 'stopped' && settled772.inFlight === 0, 'after the work settles the module reports stopped with inFlight 0');
  await setDesired(db0, ONBOARDING_MODULE, 'on', 'operator');
  await rc.client.admit();
  await rc.client.report();

  console.log('\nmaintenance fence: no dequeue, and no DB access at in_flight 0');
  fence = true;
  check(rc.shouldStop() === true, 'a raised fence makes shouldStop true');
  const hb = (await db0.query<{ heartbeat_at: string }>("SELECT heartbeat_at FROM runtime_module_state WHERE module_key = 'onboarding'"))[0].heartbeat_at;
  await sleep(20);
  const rcLater = createOnboardingRuntimeControl({ dbPath: file, fenceActive: () => true, now: () => new Date(Date.now() + 5000) });
  await rcLater.client.admit();
  await rcLater.client.report();
  await rcLater.client.heartbeat();
  const hb2 = (await db0.query<{ heartbeat_at: string }>("SELECT heartbeat_at FROM runtime_module_state WHERE module_key = 'onboarding'"))[0].heartbeat_at;
  check(hb === hb2, 'fenced and idle: admit/report/heartbeat leave the stored state untouched');
  check(rc.admission.predicate(T0) === null, 'a fenced claim is refused before any SQL is issued');
  fence = false;
  await db0.close();

  // ── Part 2: the real process ─────────────────────────────────────────────────────────────────────────
  console.log('\nreal orchestrator process');
  const file2 = join(dir, 'proc.db');
  const dbp = new DbDriver(file2);
  const backupDir = join(dir, 'backups');
  const child = spawn(process.execPath, ['src/onboarding-orchestrator-run.ts', '--loop', '--db', file2, '--interval-seconds', '4', '--admission-poll-seconds', '1'],
    { env: { ...process.env, SCOPE_BACKUP_DIR: backupDir }, stdio: 'ignore' });
  const state = async () => getModule(dbp, ONBOARDING_MODULE);
  const waitFor = async (pred: () => Promise<boolean>, ms: number): Promise<boolean> => { const end = Date.now() + ms; while (Date.now() < end) { if (await pred()) return true; await sleep(250); } return false; };
  try {
    check(await waitFor(async () => (await state())?.reportedOperational === 'idle', 30_000), 'the process registers itself and reports idle with no work');
    const idle = await state();
    check(idle?.admission === 'open' && idle.inFlight === 0, 'idle report: admission open and no work in flight');

    await setDesired(dbp, ONBOARDING_MODULE, 'off', 'operator');
    check(await waitFor(async () => (await state())?.reportedOperational === 'stopped', 30_000), 'Stop (desired off): the process reports stopped');
    const st = await state();
    check(st?.admission === 'locked' && st.resources.length === 0 && st.inFlight === 0, 'stopped report: admission locked, no resources, nothing in flight');

    await setDesired(dbp, ONBOARDING_MODULE, 'on', 'operator');
    check(await waitFor(async () => (await state())?.reportedOperational === 'idle', 30_000), 'Start (desired on): the process resumes and reports idle again');

    const lock = acquireOperationLock({ operationId: 'test-fence', kind: 'backup', origin: 'manual' }, backupDir);
    await sleep(2500); // let any pass that was already open finish and release
    const tick1 = (await dbp.query<{ last_run_at: string }>("SELECT last_run_at FROM onboarding_maintenance_ticks WHERE lane = 'supervisor'"))[0]?.last_run_at;
    const hb1 = (await dbp.query<{ heartbeat_at: string }>("SELECT heartbeat_at FROM runtime_module_state WHERE module_key = 'onboarding'"))[0].heartbeat_at;
    await sleep(2500);
    const tick2 = (await dbp.query<{ last_run_at: string }>("SELECT last_run_at FROM onboarding_maintenance_ticks WHERE lane = 'supervisor'"))[0]?.last_run_at;
    const hb3 = (await dbp.query<{ heartbeat_at: string }>("SELECT heartbeat_at FROM runtime_module_state WHERE module_key = 'onboarding'"))[0].heartbeat_at;
    check(tick1 === tick2 && hb1 === hb3, 'fence active: no heartbeat, supervisor tick or report is written');
    lock.release();
    check(await waitFor(async () => ((await dbp.query<{ heartbeat_at: string }>("SELECT heartbeat_at FROM runtime_module_state WHERE module_key = 'onboarding'"))[0].heartbeat_at) !== hb3, 30_000), 'fence lifted: the process resumes reporting on its own');
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => { child.on('exit', r); setTimeout(r, 15_000); });
    await dbp.close();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
