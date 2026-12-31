// tests/runtime-control-sleeping-scheduler.test.ts — Taiga SCOPE Story #749 / Task #767 (ADR-0075): a scheduler that SLEEPS between ticks must still
// converge on a global Stop and re-open on Start. Found by the live Stop: gmail-intake stayed `idle` with desired OFF until its next tick (hours away)
// because its liveness beat only wrote a heartbeat, so the Stop failed with drain_timeout. The shared occurrence-scheduler now re-reads admission on
// every idle beat. Isolated temp database; the scheduler is driven by its real beat (short heartbeatMs), no tick is ever run.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { createSchedulerRuntimeControl, getModule, observeStop, setDesired, startScope, stopAll } from '../src/runtime-control/index.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), 'scope-rc-sleeping-'));
const file = join(dir, 'a.db');
const db = new DbDriver(file);
try {
  await setDesired(db, 'gmail-intake', 'on', 'operator');
  const rc = createSchedulerRuntimeControl({ moduleKey: 'gmail-intake', dbPath: file, heartbeatMs: 80 });
  await rc.admit();
  await rc.settle(); // the end of the last tick: idle, then the scheduler sleeps
  rc.start();
  const state = async () => (await getModule(db, 'gmail-intake'))?.reportedOperational;
  check((await state()) === 'idle', '(precondition) the sleeping scheduler reports idle with desired ON');

  console.log('\nStop while the scheduler sleeps');
  const stop = await stopAll(db);
  const sawStopped = await (async () => { for (let i = 0; i < 200; i++) { if ((await state()) === 'stopped') return true; await sleep(50); } return false; })();
  check(sawStopped, 'within a beat the sleeping scheduler publishes stopped (no tick needed)');
  const m = await getModule(db, 'gmail-intake');
  check(m?.inFlight === 0 && m.resources.some((r) => r.kind === 'timer' && r.id === 'heartbeat'), 'stopped with 0 in flight; the supervisory heartbeat timer is not a releasable resource');
  const obs = await observeStop(db, stop.operationId, { pollMs: 50, drainTimeoutMs: 3000, quietPolls: 2 });
  check(obs.phase === 'stopped' || obs.pending.every((p) => p.moduleKey !== 'gmail-intake'), 'the Stop no longer waits on the sleeping scheduler (it is not a pending module)');

  console.log('\nStart while the scheduler sleeps');
  await startScope(db);
  const sawIdle = await (async () => { for (let i = 0; i < 200; i++) { if ((await state()) === 'idle') return true; await sleep(50); } return false; })();
  check(sawIdle, 'after Start the sleeping scheduler goes back to idle on its next beat');
  check((await getModule(db, 'gmail-intake'))?.desired === 'on', 'desired state is restored exactly');
  await rc.stop();
} finally {
  await db.close();
  rmSync(dir, { recursive: true, force: true });
}
