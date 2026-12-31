// tests/onboarding-pool-stop-claims.test.ts — Task #773: a pass ends only when every worker settled, a failed release never strands a lane claim,
// and Stop is not terminal while a pool lane claim is still live.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { runPoolPass } from '../src/onboarding-pool.ts';
import { claimLane, listClaims, listLiveClaims, releaseOwnClaims } from '../src/onboarding-claims.ts';
import { observeStop, registerModule, reportState, stopAll } from '../src/runtime-control/index.ts';
import { setOnboardingWorkerMaxima } from '../src/onboarding-worker-policy.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-pool-stop-'));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A DbDriver whose queries matching `when` throw while `armed` (fault injection on the exact statement). */
function faulty(db: DbDriver, when: (sql: string) => boolean, armed: { on: boolean }): DbDriver {
  return new Proxy(db, { get(t, k, r) {
    if (k === 'query') return (sql: string, ...a: unknown[]) => { if (armed.on && when(sql)) throw new Error('injected: database is locked'); return (t.query as (...x: unknown[]) => unknown)(sql, ...a); };
    const v = Reflect.get(t, k, r); return typeof v === 'function' ? v.bind(t) : v;
  } }) as DbDriver;
}
try {
  const db = new DbDriver(join(dir, 'p.db'));
  const T0 = '2026-10-21T12:00:00.000Z';
  const now = () => new Date(T0);

  console.log('\nthe worker releases its own lane claim (not the backstop), once, in time');
  {
    const logs: string[] = [];
    let deletes = 0;
    const counting = new Proxy(db, { get(t, k, r) {
      if (k === 'query') return (sql: string, ...a: unknown[]) => { if (sql.startsWith('DELETE FROM onboarding_lane_claims WHERE provider = ? AND worker_id = ?')) deletes++; return (t.query as (...x: unknown[]) => unknown)(sql, ...a); };
      const v = Reflect.get(t, k, r); return typeof v === 'function' ? v.bind(t) : v;
    } }) as DbDriver;
    await runPoolPass({ db: counting, now, log: (e: string) => logs.push(e) } as never, { maintenance: { 'maintenance:revalidation': async () => ({ ok: true }) }, workerPrefix: 'own' });
    check(deletes === 1, 'the pass returns after one worker-owned release (no release loop)');
    check(!logs.includes('onboarding.lane_claims_reclaimed') && (await listClaims(db, T0)).length === 0, 'the claim was released by its worker: the backstop had nothing to reclaim');
    // a transient failure of the first release attempt: the retry releases it, still without the backstop
    let failedOnce = false; const logs2: string[] = [];
    const flaky = new Proxy(db, { get(t, k, r) {
      if (k === 'query') return (sql: string, ...a: unknown[]) => { if (!failedOnce && sql.startsWith('DELETE FROM onboarding_lane_claims WHERE provider = ? AND worker_id = ?')) { failedOnce = true; throw new Error('injected: busy'); } return (t.query as (...x: unknown[]) => unknown)(sql, ...a); };
      const v = Reflect.get(t, k, r); return typeof v === 'function' ? v.bind(t) : v;
    } }) as DbDriver;
    await db.exec('DELETE FROM onboarding_maintenance_ticks');
    await runPoolPass({ db: flaky, now, log: (e: string) => logs2.push(e) } as never, { maintenance: { 'maintenance:revalidation': async () => ({ ok: true }) }, workerPrefix: 'flk' });
    check(failedOnce && !logs2.includes('onboarding.lane_claims_reclaimed') && !logs2.includes('onboarding.lane_release_failed') && (await listClaims(db, T0)).length === 0, 'a transient release failure is retried once by the worker and succeeds');
  }

  console.log('\na failed lane release is retried, then the end-of-pass backstop frees the claim');
  {
    await db.exec('DELETE FROM onboarding_maintenance_ticks');
    const armed = { on: true };
    const fdb = faulty(db, (s) => s.startsWith('DELETE FROM onboarding_lane_claims WHERE provider = ? AND worker_id = ?'), armed);
    const maintenance = { 'maintenance:revalidation': async () => ({ ok: true }) };
    const r = await runPoolPass({ db: fdb, now } as never, { maintenance, workerPrefix: 'rel' });
    check(r.lanes.some((l) => l.lane === 'maintenance:revalidation' && l.disposition === 'stepped'), 'the pass completes although every lane release failed');
    check((await listClaims(db, T0)).length === 0, 'no lane claim is left behind (the backstop released it)');
  }

  console.log('\na rejected worker cannot end the pass while another worker still runs (the detached-worker path)');
  {
    await db.exec('DELETE FROM onboarding_maintenance_ticks');
    await setOnboardingWorkerMaxima(db, { retry: 2 }, T0);
    const armed = { on: true };
    // lane A's finally throws on the maintenance tick INSERT; lane B is slow and still running when A rejects
    const fdb = faulty(db, (s) => s.includes('INSERT INTO onboarding_maintenance_ticks') && armed.on, armed);
    let bDone = false; let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const maintenance = {
      'maintenance:revalidation': async () => ({ ok: true }),
      'maintenance:expired-recheck': async () => { await gate; bDone = true; return { ok: true }; },
    };
    // only lane A's tick fails: arm it for the first INSERT only
    let first = true;
    const fdb2 = new Proxy(fdb, { get(t, k, r) {
      if (k === 'query') return (sql: string, ...a: unknown[]) => { if (sql.includes('INSERT INTO onboarding_maintenance_ticks') && first) { first = false; throw new Error('injected tick failure'); } return (db.query as (...x: unknown[]) => unknown)(sql, ...a); };
      const v = Reflect.get(t, k, r); return typeof v === 'function' ? v.bind(t) : v;
    } }) as DbDriver;
    let settledEarly = false; let outcome: unknown = null;
    const p = runPoolPass({ db: fdb2, now } as never, { maintenance, workerPrefix: 'rej' }).then((x) => { outcome = x; settledEarly = !bDone; }, (e) => { outcome = e; settledEarly = !bDone; });
    const claimed = async () => (await listLiveClaims(db, T0)).some((c) => c.workerId.startsWith('rej-') && /-(?:execution|discovery|heavy|retry)-w\d+$/.test(c.workerId));
    // A loaded runner takes longer than any fixed pause to reach the claim: wait for it.
    for (let i = 0; i < 400 && !(await claimed()); i++) await sleep(25);
    await sleep(150);
    check(!settledEarly && outcome === null, 'the pass is still running while the slow worker is in flight');
    check(await claimed(), 'its lane claim is live (a legitimate in-flight holder)');
    release();
    await p;
    check(bDone && !settledEarly, 'the pass ended only after the slow worker settled');
    check(outcome instanceof Error && /injected tick failure/.test(outcome.message), 'the first rejection is still reported');
    check((await listClaims(db, T0)).length === 0, 'every claim of the pass is released');
  }

  console.log('\nreleaseOwnClaims touches only this pass prefix');
  {
    await claimLane(db, 'lane.x', 'mine-execution-w1', T0, 60); await claimLane(db, 'lane.y', 'other-execution-w1', T0, 60);
    const freed = await releaseOwnClaims(db, 'mine');
    check(freed.length === 1 && freed[0] === 'lane.x' && (await listClaims(db, T0)).length === 1, "another process' claim is left alone");
    await db.exec("DELETE FROM onboarding_lane_claims");
  }

  console.log('\nStop is not terminal while a lane claim is live');
  {
    await db.exec('DELETE FROM runtime_modules');
    await registerModule(db, { moduleKey: 'a', shape: 'scheduler', initialDesired: 'on' }, new Date('2026-10-21T12:00:01.000Z'));
    await reportState(db, { moduleKey: 'a', operational: 'stopped', inFlight: 0, inFlightItems: [], resources: [], pid: 1, observedAt: new Date('2026-10-21T12:00:50.000Z') }, new Date('2026-10-21T12:00:50.000Z'));
    const s = await stopAll(db, new Date('2026-10-21T12:01:00.000Z'));
    await claimLane(db, 'careers.roblox.com', 'x-w2', '2026-10-21T12:00:00.000Z', 1800);
    let ms = new Date('2026-10-21T12:01:30.000Z').getTime();
    const clk = { now: () => new Date(ms), sleep: async (d: number) => { ms += d; } };
    const probe = async () => { const claims = await listLiveClaims(db, new Date(ms).toISOString()); return { quiet: claims.length === 0, ...(claims.length ? { detail: `${claims.length} onboarding lane claim(s) still live: ${claims[0].provider}` } : {}) }; };
    const o = await observeStop(db, s.operationId, { ...clk, pollMs: 1000, drainTimeoutMs: 5000, crossCheck: probe });
    check(o.phase === 'stopping' && o.error?.code === 'drain_deadline' && /careers\.roblox\.com/.test(o.error.detail ?? ''), 'modules stopped but a live claim: attention naming the lane, never stopped');
    await db.exec('DELETE FROM onboarding_lane_claims');
    const o2 = await observeStop(db, s.operationId, { ...clk, pollMs: 1000, drainTimeoutMs: 5000, crossCheck: probe });
    check(o2.phase === 'stopped', 'once the claim is gone the same operation reaches stopped');
  }
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
