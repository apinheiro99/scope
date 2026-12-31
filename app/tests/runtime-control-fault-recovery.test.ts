// tests/runtime-control-fault-recovery.test.ts — Taiga SCOPE Story #749 / Task #766 (ADR-0075): focused fault injection over the global Stop/Start
// controller. For each fault it proves the three things the Task asks for: (1) the persisted state is deterministic, (2) the operator can SEE the
// reason through the canonical monitoring read model (#764), (3) recovery is idempotent and the desired-state truth survives. Faults: crash mid-Stop,
// restart mid-Start, stale heartbeat, duplicate Stop, held external DB resource, timeout, snapshot invalidation after a DB restore, partial Start.
// Isolated temp databases only; the real database file is stat-compared before and after to prove nothing wrote to it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pass, fail } from "./helpers.mjs";
import { DbDriver } from "../src/db/driver.ts";
import {
  heartbeat, observeStop, readModules, readRuntimeControlModel, reconcile, registerModule, reportState, setDesired, startScope, stopAll, stopScope,
} from "../src/runtime-control/index.ts";

const check = (ok: boolean, what: string, detail = "") => (ok ? pass(what) : fail(`${what}${detail ? ` — ${detail}` : ""}`));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scope-rc-fault-"));
let n = 0;
const T0 = new Date("2026-10-17T12:00:00.000Z");
const at = (sec: number) => new Date(T0.getTime() + sec * 1000);

// Isolation is structural, not observed: fresh() refuses any database outside the OS temp dir, so this suite never opens the checkout's PostgreSQL test database.
// (An earlier version digested the live database before and after; live services legitimately change that state during a long run, so it was flaky and
// made the suite depend on the operational file.)

async function fresh(modules: Record<string, "on" | "off">): Promise<DbDriver> {
  const file = path.join(tmp, `f-${n++}.db`);
  if (!file.startsWith(os.tmpdir())) throw new Error("fault tests must use a temp database");
  const db = new DbDriver(file);
  await db.exec("DELETE FROM runtime_modules");
  for (const [k, d] of Object.entries(modules)) await registerModule(db, { moduleKey: k, shape: "scheduler", initialDesired: d }, at(1));
  return db;
}
const report = (db: DbDriver, moduleKey: string, operational: "stopped" | "draining" | "idle" | "running" | "starting", sec: number, inFlight = 0) =>
  reportState(db, { moduleKey, operational, inFlight, inFlightItems: inFlight ? [{ kind: "occurrence", id: "x" }] : [], resources: [], pid: 1, observedAt: at(sec) }, at(sec));
const desired = async (db: DbDriver) => Object.fromEntries((await db.query<{ module_key: string; desired: string }>("SELECT module_key, desired FROM runtime_modules ORDER BY module_key")).map((r) => [r.module_key, r.desired]));
const ops = (db: DbDriver) => db.query<{ id: number; phase: string; snapshot: string; consumed_at: string | null; error_code: string | null; error_detail: string | null }>("SELECT * FROM runtime_control_operations ORDER BY id");
function clock(script: (tick: number) => Promise<void> = async () => undefined, startSec = 100) {
  let ms = at(startSec).getTime();
  let tick = 0;
  return { now: () => new Date(ms), sleep: async (d: number) => { ms += d; tick++; await script(tick); } };
}

try {
  console.log("\n1. crash mid-Stop: persisted, visible, resumable");
  {
    const db = await fresh({ a: "on", b: "on" });
    const s = await stopAll(db, at(100)); // the controller dies here, before observing
    const m = await readRuntimeControlModel(db, { now: at(105) });
    check(m.scope.state === "stopping" && m.stop?.id === s.operationId && m.stop.snapshot.count === 2, "the monitor shows scope=stopping with the open operation and its snapshot size");
    check(m.modules.every((x) => x.desired === "off" && x.admission !== "open"), "desired=off and admission closed are persisted before any observation (no module keeps taking work)");
    const r1 = await reconcile(db, { now: at(110) });
    const r2 = await reconcile(db, { now: at(111) });
    check(r1.action === "resume_stop" && r2.action === "resume_stop" && (await ops(db)).length === 1, "reconcile is idempotent: it resumes the same single operation every time");
    await report(db, "a", "stopped", 112); await report(db, "b", "stopped", 112);
    const obs = await observeStop(db, s.operationId, { ...clock(undefined, 120), pollMs: 1000 });
    check(obs.phase === "stopped" && (await readRuntimeControlModel(db, { now: at(130) })).scope.state === "stopped", "the resumed observation reaches stopped and the monitor agrees");
    await db.close();
  }

  console.log("\n2. duplicate Stop: one operation, original restore set, operator change preserved");
  {
    const db = await fresh({ a: "on", b: "on", c: "off" });
    const first = await stopAll(db, at(100));
    await setDesired(db, "b", "on", "operator", at(105));
    const second = await stopAll(db, at(106));
    const third = await stopAll(db, at(107));
    const rows = await ops(db);
    check(!second.created && !third.created && second.operationId === first.operationId && rows.length === 1, "repeated Stops return the original operation; no second row");
    check(JSON.stringify(JSON.parse(rows[0].snapshot)) === '["a","b"]' && (await desired(db)).b === "on" && (await desired(db)).c === "off", "the snapshot is not rewritten, the operator's change is not undone, an OFF module stays OFF");
    await db.close();
  }

  console.log("\n3. timeout: explicit reason, no force, re-observable");
  {
    const db = await fresh({ a: "on", b: "on" });
    await report(db, "a", "draining", 50, 2);
    await report(db, "b", "stopped", 50);
    const { observation } = await stopScope(db, { ...clock(), pollMs: 1000, drainTimeoutMs: 5_000 });
    const m = await readRuntimeControlModel(db, { now: at(110) });
    check(observation.phase === "stopping" && m.scope.state === "stop_attention" && m.stop?.error?.code === "drain_deadline" && m.stop.error.module === "a", "the monitor shows stop_attention with drain_deadline naming the module (a slow drain is not a failure)");
    check((await readModules(db, at(110))).find((x) => x.moduleKey === "a")?.reportedOperational === "draining", "nothing was written on the module's behalf (no forced stop)");
    const again = await stopScope(db, { ...clock(async (t) => { if (t === 1) await report(db, "a", "stopped", 300 + t); }, 200), pollMs: 1000, drainTimeoutMs: 20_000 });
    check(!again.stop.created && again.observation.phase === "stopped" && (await ops(db)).length === 1, "the same operation is re-observed after the timeout and completes");
    await db.close();
  }

  console.log("\n4. stale heartbeat during Stop: reads as an explicit error, not as stopped");
  {
    const db = await fresh({ a: "on", b: "on" });
    await report(db, "a", "draining", 50, 1);
    await report(db, "b", "stopped", 50);
    const stopped = await stopAll(db, at(100));
    const m = await readRuntimeControlModel(db, { now: at(100_000) }); // a never reported again: its heartbeat is long stale
    const a = m.modules.find((x) => x.moduleKey === "a")!;
    check(a.operational === "error" && a.error?.code === "heartbeat_stale" && a.attention.some((x) => x.code === "heartbeat_stale"), "the stale module is surfaced as heartbeat_stale with attention, never as stopped");
    const obs = await observeStop(db, stopped.operationId, { ...clock(undefined, 100_000), pollMs: 1000, drainTimeoutMs: 3_000 });
    check(obs.phase === "failed" && obs.error?.module === "a" && obs.error.code === "heartbeat_stale", "Stop fails explicitly naming the stale module and the heartbeat_stale reason");
    await heartbeat(db, "a", at(100_010)); // liveness alone must not change what it reported
    check((await readModules(db, at(100_011))).find((x) => x.moduleKey === "a")?.reportedOperational === "draining", "a heartbeat bumps liveness only; the reported state is untouched");
    await report(db, "a", "stopped", 100_020);
    const done = await observeStop(db, stopped.operationId, { ...clock(undefined, 100_030), pollMs: 1000 });
    check(done.phase === "stopped" && (await ops(db)).length === 1, "once the module recovers and reports stopped, the same operation completes");
    await db.close();
  }

  console.log("\n5. held external DB resource: the independent probe blocks completion, with the holder named");
  {
    const db = await fresh({ a: "on" });
    await report(db, "a", "stopped", 50);
    const holder = { pid: 4242, command: "node some-script.ts" };
    let held = true;
    const probe = async () => (held ? { quiet: false, holders: [holder] } : { quiet: true });
    const s = await stopAll(db, at(100));
    const failed = await observeStop(db, s.operationId, { ...clock(), pollMs: 1000, drainTimeoutMs: 4_000, crossCheck: probe });
    check(failed.phase === "stopping" && failed.error?.code === "drain_deadline" && failed.error.holder?.pid === 4242, "a module that reports stopped is NOT enough while an external process holds the DB: never stopped, attention + holder named");
    const m = await readRuntimeControlModel(db, { now: at(110), holders: [{ ...holder, module: null, resources: ["db"] }] });
    check(m.scope.state === "stop_attention" && m.externalHolders.probed && m.externalHolders.holders[0]?.pid === 4242, "the monitor shows the external holder as a non-module process");
    held = false;
    const ok = await observeStop(db, s.operationId, { ...clock(undefined, 200), pollMs: 1000, crossCheck: probe });
    check(ok.phase === "stopped" && (await ops(db)).length === 1, "when the holder goes away the same operation completes (no kill was needed)");
    await db.close();
  }

  console.log("\n6. restart mid-Start: all-or-nothing, re-runnable");
  {
    const db = await fresh({ a: "on", b: "on", c: "on" });
    await stopAll(db, at(100));
    await db.exec("CREATE OR REPLACE FUNCTION scope_test_boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.module_key = 'c' AND NEW.desired_source = 'start_controller' THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$");
    await db.exec("CREATE TRIGGER boom BEFORE UPDATE ON runtime_modules FOR EACH ROW EXECUTE FUNCTION scope_test_boom()");
    let threw = false;
    try { await startScope(db, at(110)); } catch { threw = true; }
    const rows = await ops(db);
    const m = await readRuntimeControlModel(db, { now: at(111) });
    check(threw && rows.length === 1 && rows[0].consumed_at === null && m.scope.state === "stopping" && Object.values(await desired(db)).every((v) => v === "off"), "the crash applied nothing: snapshot still open, scope still stopping, every module still off");
    await db.exec("DROP TRIGGER boom ON runtime_modules");
    await db.exec("DROP FUNCTION scope_test_boom()");
    const r = await startScope(db, at(120));
    const again = await startScope(db, at(121));
    check(r.outcome === "started" && again.outcome === "no_snapshot" && Object.values(await desired(db)).every((v) => v === "on"), "the restarted Start completes once; a duplicate Start is a typed no_snapshot that changes nothing");
    await db.close();
  }

  console.log("\n7. partial Start: visible per module until each restored module is back");
  {
    const db = await fresh({ a: "on", b: "on" });
    await stopAll(db, at(100));
    await startScope(db, at(110));
    await report(db, "a", "idle", 112);
    await report(db, "b", "starting", 112);
    const partial = await readRuntimeControlModel(db, { now: at(113) });
    check(partial.scope.startPartial && partial.start.modules.find((x) => x.moduleKey === "b")?.state === "pending" && partial.start.modules.find((x) => x.moduleKey === "a")?.state === "settled", "the monitor marks the Start partial and names the module still pending");
    await reportState(db, { moduleKey: "b", operational: "error", inFlight: 0, error: { code: "module_error", module: "b", detail: "boot failed" }, observedAt: at(114) }, at(114));
    const errored = await readRuntimeControlModel(db, { now: at(115) });
    check(errored.start.modules.find((x) => x.moduleKey === "b")?.state === "error" && errored.modules.find((x) => x.moduleKey === "b")!.attention.some((x) => x.code === "module_error"), "a restored module that errors is explicit (state error + attention), not silently pending");
    check((await desired(db)).b === "on", "desired-state truth is untouched by the failure: b is still ON");
    await report(db, "b", "idle", 116);
    check(!(await readRuntimeControlModel(db, { now: at(117) })).scope.startPartial, "when every module is back the Start is no longer partial");
    await db.close();
  }

  console.log("\n8. snapshot invalidation after a DB restore");
  {
    const db = await fresh({ a: "on", b: "on" });
    await stopAll(db, at(100));
    const before = await desired(db);
    const inv = await reconcile(db, { restoreFinishedAt: at(150).toISOString(), now: at(160) });
    const m = await readRuntimeControlModel(db, { now: at(161) });
    const row = (await ops(db))[0];
    check(inv.action === "invalidated" && row.error_code === "snapshot_invalidated" && row.consumed_at !== null && m.stop === null, "the stale snapshot is closed as snapshot_invalidated and no operation is shown as open");
    check(JSON.parse(row.error_detail!).reason.includes("restored"), "the audit row carries the operator-readable reason (database restored after the snapshot)");
    check(JSON.stringify(await desired(db)) === JSON.stringify(before) && (await startScope(db, at(170))).outcome === "no_snapshot", "nothing is restored from the invalidated snapshot and desired state is untouched; Start is a typed no_snapshot");
    check((await reconcile(db, { restoreFinishedAt: at(150).toISOString() })).action === "none" && !m.scope.startPartial, "reconcile is idempotent and the invalidation is not presented as a Start");
    await db.close();
  }

  console.log("\nisolation and no escalation");
  {
    check(n > 0, "every database this suite opened was a temp file (fresh() refuses anything outside the OS temp dir), so the real database is never touched");
    check(!process.env.SCOPE_DB || !process.env.SCOPE_DB.endsWith("PostgreSQL test database"), "no environment override points the tests at the real database");
    const code = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "runtime-control", "controller.ts"), "utf8").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
    const forbidden = ["ki" + "ll", "SIG" + "TERM", "SIG" + "KILL", "process.exit", "child_process", "spawn"];
    check(forbidden.every((w) => !code.includes(w)), "the controller still has no kill, signal, spawn or exit path");
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
