// tests/runtime-control-host.test.ts — Task #773: the API-hosted Stop observer. A Stop left failed by the old drain timeout (or caught mid-way) converges at
// boot without operator replay, and an observation survives the API releasing its own database connection meanwhile.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pass, fail } from "./helpers.mjs";
import { DbDriver } from "../src/db/driver.ts";
import { registerModule, reportState, stopAll } from "../src/runtime-control/index.ts";
import { isObserving, observeInBackground, reconcileRuntimeControl } from "../src/observability-api/runtime-control-host.ts";

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scope-rc-host-"));
const T0 = new Date("2026-10-20T12:00:00.000Z");
const at = (sec: number) => new Date(T0.getTime() + sec * 1000);
const quiet = async () => ({ quiet: true });
const until = async (cond: () => Promise<boolean> | boolean) => { for (let i = 0; i < 200; i++) { if (await cond()) return true; await new Promise((r) => setTimeout(r, 25)); } return false; };

async function fresh(name: string): Promise<DbDriver> {
  const db = new DbDriver(path.join(tmp, name));
  await db.exec("DELETE FROM runtime_modules");
  await registerModule(db, { moduleKey: "a", shape: "scheduler", initialDesired: "on" }, at(1));
  return db;
}
const phase = async (db: DbDriver) => (await db.query<{ phase: string; error_code: string | null }>("SELECT phase, error_code FROM runtime_control_operations WHERE consumed_at IS NULL"))[0];
const stopped = (db: DbDriver, sec: number) => reportState(db, { moduleKey: "a", operational: "stopped", inFlight: 0, inFlightItems: [], resources: [], pid: 1, observedAt: at(sec) }, at(sec));

try {
  console.log("\nboot reconcile resumes a Stop left FAILED by the old drain timeout");
  {
    const db = await fresh("boot.db");
    await stopped(db, 50);
    const s = await stopAll(db, at(100));
    await db.exec("UPDATE runtime_control_operations SET phase = 'failed', error_code = 'drain_timeout', error_detail = '{\"code\":\"drain_timeout\"}' WHERE id = ?", [s.operationId]);
    // the real clock is used by the observer; the module report must be fresh for it
    await reportState(db, { moduleKey: "a", operational: "stopped", inFlight: 0, inFlightItems: [], resources: [], pid: 1, observedAt: new Date() }, new Date());
    const r = await reconcileRuntimeControl(() => db, { restoreFinishedAt: null, observe: { crossCheck: quiet } }); // the boot step (hostRuntimeControlAtBoot) is this call, retried while the DB is fenced
    check(r?.action === "resume_stop" && r.operationId === s.operationId, "boot reconcile resumes the failed-by-timeout operation");
    check(await until(async () => (await phase(db)).phase === "stopped"), "and it converges to terminal stopped with no operator replay");
    check((await phase(db)).error_code === null, "the stale failure reason is gone once the modules are actually quiet");
    check(await until(() => !isObserving()), "the observer slot is released");
    await db.close();
  }

  console.log("\nan observation survives the API releasing its connection");
  {
    const db = await fresh("reopen.db");
    await reportState(db, { moduleKey: "a", operational: "draining", inFlight: 1, inFlightItems: [{ kind: "unit", id: "1" }], resources: [], pid: 1, observedAt: new Date() }, new Date());
    const s = await stopAll(db);
    let calls = 0;
    const closed = new DbDriver(path.join(tmp, "closed.db"));
    await closed.close(); // a driver whose connection was released: every use throws
    const source = () => (++calls <= 2 ? closed : db);
    const started = observeInBackground(source, s.operationId, { crossCheck: quiet, pollMs: 20, slowPollMs: 20, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))) });
    check(started && isObserving(), "one observer is running");
    check(!observeInBackground(source, s.operationId), "a second observation of the same process is a no-op");
    await until(() => calls > 2);
    await reportState(db, { moduleKey: "a", operational: "stopped", inFlight: 0, inFlightItems: [], resources: [], pid: 1, observedAt: new Date() }, new Date());
    check(await until(async () => (await phase(db)).phase === "stopped"), "after the released handle was reopened the same operation still converges to stopped");
    await until(() => !isObserving());
    await db.close();
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
