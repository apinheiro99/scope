// tests/runtime-control-controller.test.ts — Taiga SCOPE Story #749 / Task #762 (ADR-0075 RC-6..RC-11): the global Stop/Start controller over the
// shared store. Isolated temp DBs only. Covers: atomic Stop, double Stop, crash mid-Stop, convergence by the modules' own reports (no force path),
// drain timeout, Start with operator precedence, added/removed modules, fault-injected Start (restart mid-Start), partial-Start visibility,
// snapshot audit and invalidation on DB restore.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pass, fail } from "./helpers.mjs";
import { DbDriver } from "../src/db/driver.ts";
import {
  getModule, observeStop, readModules, readStartProgress, reconcile, registerModule, reportState, setDesired, startScope, stopAll, stopScope,
} from "../src/runtime-control/index.ts";

const check = (ok: boolean, what: string, detail = "") => (ok ? pass(what) : fail(`${what}${detail ? ` — ${detail}` : ""}`));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scope-rc-controller-"));
let n = 0;
const T0 = new Date("2026-10-17T12:00:00.000Z");
const at = (sec: number) => new Date(T0.getTime() + sec * 1000);

async function fresh(modules: Record<string, "on" | "off">): Promise<DbDriver> {
  const db = new DbDriver(path.join(tmp, `c-${n++}.db`));
  await db.exec("DELETE FROM runtime_modules");
  for (const [k, d] of Object.entries(modules)) await registerModule(db, { moduleKey: k, shape: "scheduler", initialDesired: d }, at(1));
  return db;
}
const report = (db: DbDriver, moduleKey: string, operational: "stopped" | "draining" | "idle" | "running" | "starting", sec: number, inFlight = 0) =>
  reportState(db, { moduleKey, operational, inFlight, inFlightItems: inFlight ? [{ kind: "occurrence", id: "x" }] : [], resources: [], pid: 1, observedAt: at(sec) }, at(sec));
const desired = async (db: DbDriver) => Object.fromEntries((await db.query<{ module_key: string; desired: string }>("SELECT module_key, desired FROM runtime_modules")).map((r) => [r.module_key, r.desired]));
const ops = (db: DbDriver) => db.query<{ id: number; phase: string; snapshot: string; consumed_at: string | null; outcomes: string | null; error_code: string | null; error_detail: string | null }>("SELECT * FROM runtime_control_operations ORDER BY id");
// a controllable clock + sleep: every sleep advances the clock and runs the scripted module behaviour
function clock(script: (tick: number) => Promise<void> = async () => undefined) {
  let ms = at(100).getTime();
  let tick = 0;
  return { now: () => new Date(ms), sleep: async (d: number) => { ms += d; tick++; await script(tick); } };
}

try {
  console.log("\natomic Stop");
  {
    const db = await fresh({ a: "on", b: "on", c: "off" });
    await db.exec("CREATE OR REPLACE FUNCTION scope_test_boom_stop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.module_key = 'b' AND NEW.desired_source = 'stop_controller' THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$");
    await db.exec("CREATE TRIGGER boom BEFORE UPDATE ON runtime_modules FOR EACH ROW EXECUTE FUNCTION scope_test_boom_stop()");
    let threw = false;
    try { await stopAll(db, at(100)); } catch { threw = true; }
    const d = await desired(db);
    check(threw && (await ops(db)).length === 0 && d.a === "on" && d.b === "on", "a failure in the middle of Stop rolls everything back: no snapshot, no flip");
    await db.exec("DROP TRIGGER boom ON runtime_modules; DROP FUNCTION scope_test_boom_stop()");
    const r = await stopAll(db, at(101));
    check(r.created && JSON.stringify(r.snapshot) === '["a","b"]' && (await desired(db)).a === "off" && (await desired(db)).b === "off", "Stop persists the prior-ON snapshot and flips exactly those modules together");
    check((await desired(db)).c === "off", "a module that was OFF stays OFF and is not in the snapshot");
    await db.close();
  }

  console.log("\ndouble Stop keeps the original restore set");
  {
    const db = await fresh({ a: "on", b: "on" });
    const first = await stopAll(db, at(100));
    await setDesired(db, "b", "on", "operator", at(105)); // the operator re-enables b while stopped
    const second = await stopAll(db, at(110));
    const rows = await ops(db);
    check(!second.created && second.operationId === first.operationId && JSON.stringify(second.snapshot) === '["a","b"]' && rows.length === 1, "a repeated Stop returns the original operation and restore set");
    check(JSON.parse(rows[0].snapshot).length === 2 && (await desired(db)).b === "on", "the repeated Stop does not overwrite the snapshot nor undo the operator's change");
    await db.close();
  }

  console.log("\nconvergence is observed from the modules' own reports");
  {
    const db = await fresh({ a: "on", b: "on" });
    await report(db, "a", "running", 50, 1);
    await report(db, "b", "idle", 50);
    const clk = clock(async (t) => {
      if (t === 2) await report(db, "a", "stopped", 100 + t); // a drains its in-flight work and reports stopped
      if (t === 1) await report(db, "b", "stopped", 100 + t);
    });
    const { stop, observation } = await stopScope(db, { ...clk, pollMs: 1000, drainTimeoutMs: 60_000 });
    check(stop.created && observation.phase === "stopped" && observation.pending.length === 0, "Stop completes only after every stopped module reported stopped itself");
    check((await ops(db))[0].phase === "stopped", "the operation phase is persisted as stopped");
    const states = await db.query<{ module_key: string; operational: string }>("SELECT module_key, operational FROM runtime_module_state ORDER BY module_key");
    check(states.every((s) => s.operational === "stopped"), "(sanity) the stopped states are the modules' own reports, written by the test as the modules");
    await db.close();
  }

  console.log("\ndrain timeout is an explicit failure, never a forced stop");
  {
    const db = await fresh({ a: "on", b: "on" });
    await report(db, "a", "draining", 50, 2);
    await report(db, "b", "stopped", 50);
    const { observation } = await stopScope(db, { ...clock(), pollMs: 1000, drainTimeoutMs: 5_000 });
    check(observation.phase === "stopping" && observation.error?.code === "drain_deadline" && observation.error.module === "a", "observation deadline: still stopping, flagged drain_deadline naming the module (Task #773: not a failure)");
    const row = (await ops(db))[0];
    check(row.phase === "stopping" && row.error_code === "drain_deadline" && row.consumed_at === null && JSON.parse(row.snapshot).length === 2, "the draining operation stays open with its snapshot intact and the attention reason");
    check((await getModule(db, "a", at(200)))?.reportedOperational === "draining", "the controller left the module alone (no state written on its behalf)");
    const again = await stopScope(db, { ...clock(async (t) => { if (t === 1) await report(db, "a", "stopped", 300 + t); }), pollMs: 1000, drainTimeoutMs: 20_000 });
    check(!again.stop.created && again.observation.phase === "stopped", "a repeated Stop re-observes the same operation and can finish later");
    await db.close();
  }

  console.log("\nTask #773: a slow drain converges by itself, a module error is a real failure");
  {
    const db = await fresh({ a: "on", b: "on" });
    await report(db, "a", "draining", 50, 2);
    await report(db, "b", "stopped", 50);
    // host mode: the deadline passes (attention), observation continues, the work releases later -> terminal stopped, no operator replay
    const { stop, observation } = await stopScope(db, { ...clock(async (t) => { if (t === 12) await report(db, "a", "stopped", 139); }), pollMs: 1000, slowPollMs: 5_000, drainTimeoutMs: 5_000, keepObserving: true });
    check(observation.phase === "stopped" && observation.error === null, "keepObserving: past the deadline it keeps observing and ends in terminal stopped");
    const row = (await ops(db))[0];
    check(row.phase === "stopped" && row.error_code === null && row.error_detail === null && stop.created, "the attention reason is cleared on convergence; same single operation");
    await db.close();
  }
  {
    const db = await fresh({ a: "on" });
    await report(db, "a", "draining", 50, 1);
    const s = await stopAll(db, at(100));
    await observeStop(db, s.operationId, { ...clock(), pollMs: 1000, drainTimeoutMs: 3_000 }); // deadline: attention
    await reportState(db, { moduleKey: "a", operational: "error", inFlight: 1, inFlightItems: [], resources: [], pid: 1, observedAt: at(200), error: { code: "module_error", detail: "boom" } } as never, at(200));
    const failed = await observeStop(db, s.operationId, { now: () => at(201), sleep: async () => undefined, pollMs: 1000, drainTimeoutMs: 0 });
    check(failed.phase === "failed" && failed.error?.code === "module_error", "a module that reports an actual error at the deadline is a real failure (module named), not a slow drain");
    await db.close();
  }
  {
    const db = await fresh({ a: "on" });
    await report(db, "a", "draining", 50, 1);
    const s = await stopAll(db, at(100));
    await db.exec("UPDATE runtime_control_operations SET phase = 'failed', error_code = 'drain_timeout', error_detail = ? WHERE id = ?", [JSON.stringify({ code: "drain_timeout", module: "a" }), s.operationId]);
    const r = await reconcile(db, { now: at(110) });
    check(r.action === "resume_stop" && r.operationId === s.operationId, "boot reconcile resumes a Stop left FAILED by the old drain timeout (it converges without operator replay)");
    await db.exec("UPDATE runtime_control_operations SET error_code = 'module_error' WHERE id = ?", [s.operationId]);
    check((await reconcile(db, { now: at(111) })).action === "left_open", "a Stop failed by a real module error stays open for the operator");
    await db.close();
  }

  console.log("\ncrash mid-Stop recovers deterministically");
  {
    const db = await fresh({ a: "on", b: "on" });
    const s = await stopAll(db, at(100)); // controller dies right after the atomic flip, before observing
    check((await ops(db))[0].phase === "stopping", "the crash left a persisted operation in stopping");
    const r = await reconcile(db, { now: at(110) });
    check(r.action === "resume_stop" && r.operationId === s.operationId, "boot reconcile resumes waiting on the same operation");
    await report(db, "a", "stopped", 111);
    await report(db, "b", "stopped", 111);
    const obs = await observeStop(db, s.operationId, { ...clock(), pollMs: 1000 });
    check(obs.phase === "stopped" && JSON.parse((await ops(db))[0].snapshot).length === 2, "resumed observation reaches stopped without rewriting the snapshot");
    check((await reconcile(db)).action === "left_open", "a stopped operation stays open for the operator's Start");
    await db.close();
  }

  console.log("\noperator precedence at Start");
  {
    const db = await fresh({ a: "on", b: "on", c: "off", d: "off" });
    await stopAll(db, at(100));
    await setDesired(db, "a", "off", "operator", at(105)); // snapshot module, operator keeps it off
    await setDesired(db, "d", "on", "operator", at(106)); // module that was OFF, operator turned it on while stopped
    const r = await startScope(db, at(110));
    const d = await desired(db);
    check(r.outcome === "started" && r.outcomes.a === "kept_operator_override" && d.a === "off", "a snapshot module the operator changed stays as the operator set it");
    check(r.outcome === "started" && r.outcomes.b === "restored" && d.b === "on", "an untouched prior-ON module is restored");
    check(r.outcome === "started" && r.outcomes.c === "kept_off" && d.c === "off", "a module originally OFF stays OFF");
    check(r.outcome === "started" && r.outcomes.d === "kept_operator_override" && d.d === "on", "a module manually ON while stopped stays ON and is not counted as restored");
    const row = (await ops(db))[0];
    check(row.phase === "completed" && row.consumed_at !== null && JSON.parse(row.outcomes!).b === "restored", "the snapshot is consumed and the per-module outcome is persisted");
    check((await startScope(db, at(120))).outcome === "no_snapshot", "a second Start is a typed no-op");
    check((await getModule(db, "b", at(121)))?.snapshotOutcome === "restored", "the outcome is visible per module in the read model");
    await db.close();
  }

  console.log("\nmodules added and removed between Stop and Start");
  {
    const db = await fresh({ a: "on", b: "on" });
    await stopAll(db, at(100));
    await registerModule(db, { moduleKey: "late", shape: "unit", hostModuleKey: "a", initialDesired: "on" }, at(105)); // registered at its first governed run
    await registerModule(db, { moduleKey: "late-off", shape: "scheduler", initialDesired: "off" }, at(106));
    await report(db, "a", "stopped", 107);
    await report(db, "b", "stopped", 107);
    const obs = await observeStop(db, (await ops(db))[0].id, { ...clock(), pollMs: 1000 });
    check(obs.phase === "stopped" && obs.addedWhileStopping.includes("late"), "a module added while stopping is reported, never counted for convergence nor added to the restore set");
    // b is removed from the registry (e.g. a restored older database) before Start
    await db.exec("DELETE FROM runtime_module_state WHERE module_key = 'b'");
    await db.exec("DELETE FROM runtime_modules WHERE module_key = 'b'");
    const r = await startScope(db, at(120));
    const d = await desired(db);
    check(r.outcome === "started" && r.outcomes.a === "restored" && d.a === "on", "the registered snapshot module is restored");
    check(r.outcome === "started" && !("late" in r.outcomes) && !("late-off" in r.outcomes) && d.late === "on", "modules added after the Stop get no outcome and are not touched");
    check(r.outcome === "started" && !("b" in r.outcomes) && JSON.parse((await ops(db))[0].error_detail!).unregistered[0] === "b", "a removed snapshot module is recorded as unregistered, never guessed");
    const prog = await readStartProgress(db, at(121));
    check(prog.partial && prog.unregistered[0] === "b", "the removal keeps the Start visibly partial");
    await db.close();
  }

  console.log("\nrestart mid-Start and partial-Start visibility");
  {
    const db = await fresh({ a: "on", b: "on", c: "on" });
    await stopAll(db, at(100));
    await db.exec("CREATE OR REPLACE FUNCTION scope_test_boom_start() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.module_key = 'c' AND NEW.desired_source = 'start_controller' THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$");
    await db.exec("CREATE TRIGGER boom BEFORE UPDATE ON runtime_modules FOR EACH ROW EXECUTE FUNCTION scope_test_boom_start()");
    let threw = false;
    try { await startScope(db, at(110)); } catch { threw = true; }
    const d1 = await desired(db);
    const open1 = (await ops(db))[0];
    check(threw && d1.a === "off" && d1.b === "off" && d1.c === "off" && open1.consumed_at === null, "a crash in the middle of Start applies nothing: every flip and the snapshot are untouched");
    await db.exec("DROP TRIGGER boom ON runtime_modules; DROP FUNCTION scope_test_boom_start()");
    const r = await startScope(db, at(111)); // restart: the same Start simply runs again
    const d2 = await desired(db);
    check(r.outcome === "started" && d2.a === "on" && d2.b === "on" && d2.c === "on" && Object.values(r.outcomes).every((o) => o === "restored"), "after the restart Start completes with the same result");
    await report(db, "a", "idle", 112);
    await report(db, "b", "starting", 112);
    await report(db, "c", "stopped", 112);
    const prog = await readStartProgress(db, at(113));
    const st = Object.fromEntries(prog.modules.map((m) => [m.moduleKey, m.state]));
    check(prog.partial && st.a === "settled" && st.b === "pending" && st.c === "pending", "partial Start stays visible per module (settled vs pending)");
    await report(db, "b", "idle", 114);
    await report(db, "c", "idle", 114);
    check(!(await readStartProgress(db, at(115))).partial, "once every restored module is back the Start is no longer partial");
    await db.close();
  }

  console.log("\nsnapshot invalidation on DB restore");
  {
    const db = await fresh({ a: "on", b: "on" });
    await stopAll(db, at(100));
    const before = await desired(db);
    const none = await reconcile(db, { restoreFinishedAt: "2026-10-17T11:00:00.000Z", now: at(120) }); // restore older than the snapshot: still valid
    check(none.action === "resume_stop", "a restore that finished BEFORE the snapshot leaves it valid (reconcile just resumes the Stop)");
    const inv = await reconcile(db, { restoreFinishedAt: at(150).toISOString(), now: at(160) });
    const row = (await ops(db))[0];
    check(inv.action === "invalidated" && row.error_code === "snapshot_invalidated" && row.consumed_at !== null && JSON.parse(row.error_detail!).reason.includes("restored"), "a restore after the snapshot closes it as snapshot_invalidated with the reason (audited)");
    check(JSON.stringify(await desired(db)) === JSON.stringify(before) && (await startScope(db, at(170))).outcome === "no_snapshot", "invalidation restores nothing and touches no desired state; Start is then a typed no_snapshot");
    check((await reconcile(db, { restoreFinishedAt: at(150).toISOString() })).action === "none", "reconcile is idempotent");
    check(!(await readStartProgress(db, at(171))).partial, "an invalidated snapshot is not presented as a Start");
    await db.close();
  }

  console.log("\nno force path, no control-plane reach");
  {
    const code = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "runtime-control", "controller.ts"), "utf8").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
    const forbidden = ["ki" + "ll", "SIG" + "TERM", "SIG" + "KILL", "SIG" + "INT", "process.exit", "child_process", "spawn", "execSync", "execFile"];
    check(forbidden.every((w) => !code.includes(w)), "controller.ts contains no process-signal, spawn or exit call");
    check(!/from "node:(child_process|os|fs)"/.test(code) && !/\bprocess\./.test(code), "controller.ts imports nothing that can reach a process");
    const db = await fresh({ a: "on" });
    const keys = (await readModules(db, at(1))).map((m) => m.moduleKey);
    check(!keys.some((k) => /^(api|web|mcp)$/.test(k)), "API / Web / MCP are not modules, so Stop cannot address them");
    await db.close();
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
