// tests/runtime-control-store.test.ts — Taiga SCOPE Story #749 / Task #751 (ADR-0075): the shared runtime-control
// persistence, store primitives and client. Isolated temp DB only (never the operational database); module adoption is out of scope.
//
// Covers ADR-0075: vocabulary and derivation (section 2), RC-1 admission, RC-3/RC-4 fence + zero-DB, RC-6 atomic/idempotent
// Stop, RC-7 Start with operator override, RC-8 single-transaction Start, RC-9 stale heartbeat vs stopped, RC-12 reporting,
// RC-13 maintenance quiesce without touching desired, RC-15 late reports; and the three runtime shapes through one library.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pass, fail } from "./helpers.mjs";
import { DbDriver } from "../src/db/driver.ts";
import {
  RuntimeControlClient,
  RuntimeControlError,
  deriveOperational,
  registerModule,
  setDesired,
  getModule,
  readModules,
  reportState,
  acquireQuiesce,
  releaseQuiesce,
  stopAll,
  startAll,
  setStopPhase,
} from "../src/runtime-control/index.ts";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "scope-runtime-control-test-"));
let dbCounter = 0;
const T0 = new Date("2026-10-17T12:00:00.000Z");
const at = (sec: number) => new Date(T0.getTime() + sec * 1000);

async function freshDb(clean = true): Promise<DbDriver> {
  const db = new DbDriver(path.join(tmpDir, `rc-${dbCounter++}.db`));
  // migration v57 (Task #752) seeds the scheduler modules (four canonical after the Retrieval Retry retirement); these store-level tests register their own modules on a clean table
  if (clean) await db.exec("DELETE FROM runtime_modules");
  return db;
}
function check(cond: boolean, ok: string, bad: string) { cond ? pass(ok) : fail(bad); }
async function throwsCode(fn: () => Promise<unknown>): Promise<string | null> {
  try { await fn(); return null; } catch (e) { return e instanceof RuntimeControlError ? e.code : `other:${(e as Error).message}`; }
}

// ── canonical PostgreSQL baseline ────────────────────────────────────────────────────────────────
{
  const db = await freshDb(false);
  const tables = (await db.query<{ name: string }>("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name IN ('runtime_modules','runtime_module_state','runtime_control_operations','runtime_quiesce_requests') ORDER BY table_name")).map((r) => r.name);
  check(
    JSON.stringify(tables) === JSON.stringify(["runtime_control_operations", "runtime_module_state", "runtime_modules", "runtime_quiesce_requests"]),
    "canonical schema contains the four runtime-control tables",
    `unexpected tables: ${tables}`,
  );
  const seeded = (await db.query<{ module_key: string }>("SELECT module_key FROM runtime_modules ORDER BY module_key")).map((r) => r.module_key);
  check(JSON.stringify(seeded) === JSON.stringify(["discovery", "gmail-intake", "rank", "scan"]), "canonical PostgreSQL baseline seeds the four scheduler modules", `seeded ${seeded}`);
  const version = Number((await db.query<{ version: number }>("SELECT MAX(version) AS version FROM db_migrations"))[0]?.version ?? 0);
  check(version >= 77, "canonical PostgreSQL schema records the current baseline version", `version ${version}`);
  await db.close();
}

// ── vocabulary: pure derivation ──────────────────────────────────────────────────────────────────────
{
  check(deriveOperational({ admission: "open", inFlight: 2, previous: "idle" }) === "running", "open + work -> running", "derive running");
  check(deriveOperational({ admission: "open", inFlight: 0, previous: "running" }) === "idle", "open + no work -> idle", "derive idle");
  check(deriveOperational({ admission: "locked", inFlight: 1, previous: "running" }) === "draining", "locked + work -> draining", "derive draining");
  check(deriveOperational({ admission: "locked", inFlight: 0, previous: "draining" }) === "stopped", "locked + quiescent -> stopped", "derive stopped");
  check(deriveOperational({ admission: "locked", inFlight: 0, releasableResources: 1, previous: "draining" }) === "draining", "locked + no work but a releasable resource still held -> draining, never stopped", "derive stopped with resources");
  check(deriveOperational({ admission: "open", inFlight: 0, previous: "stopped" }) === "starting", "open after stopped -> starting", "derive starting after stopped");
  check(deriveOperational({ admission: "open", inFlight: 0, previous: null }) === "starting", "open with no previous report -> starting", "derive starting boot");
}

// ── register / desired / admission ───────────────────────────────────────────────────────────────────
{
  const db = await freshDb();
  await registerModule(db, { moduleKey: "onboarding", shape: "pool", initialDesired: "on" }, at(0));
  await registerModule(db, { moduleKey: "onboarding", shape: "pool", initialDesired: "off" }, at(5)); // idempotent: never changes existing desired
  const m = await getModule(db, "onboarding", at(6));
  check(m !== null && m.desired === "on" && m.desiredSource === "migration", "registerModule is idempotent and never rewrites desired", `registered: ${JSON.stringify(m)}`);
  check(m!.admission === "open" && m!.admissionReasons.length === 0, "desired on + no quiesce -> admission open", `admission ${m!.admission}`);

  check((await throwsCode(() => setDesired(db, "nope", "off", "operator", at(7)))) === "unknown_module", "setDesired on an unknown module is a typed error", "unknown module not rejected");
  check((await throwsCode(() => setDesired(db, "onboarding", "off", "stop_controller" as never, at(7)))) === "invalid_source", "setDesired accepts only operator|migration (controllers use the Stop/Start primitives)", "controller source accepted");

  await setDesired(db, "onboarding", "off", "operator", at(10));
  const off = await getModule(db, "onboarding", at(11));
  check(off!.desired === "off" && off!.admission === "locked" && off!.admissionReasons.join() === "desired_off", "desired off -> locked, reason desired_off", `off view ${JSON.stringify(off)}`);
  check(off!.desiredChangedAt === at(10).toISOString() && off!.desiredSource === "operator", "desired write records desired_source + desired_changed_at", "desired provenance missing");

  // unit module: effective admission = host AND own
  await registerModule(db, { moduleKey: "expired-recheck", shape: "unit", hostModuleKey: "onboarding", initialDesired: "on" }, at(0));
  const unit = await getModule(db, "expired-recheck", at(11));
  check(unit!.admission === "locked" && unit!.admissionReasons.includes("host_locked"), "unit module is locked while its host is locked (reason host_locked)", `unit view ${JSON.stringify(unit)}`);
  check((await throwsCode(() => registerModule(db, { moduleKey: "x", shape: "unit", hostModuleKey: "ghost", initialDesired: "on" }, at(0)))) === "unknown_host", "a unit module with an unknown host is rejected", "unknown host accepted");
  await db.close();
}

// ── reportState validation, late reports, duration, stale heartbeat ──────────────────────────────────
{
  const db = await freshDb();
  await registerModule(db, { moduleKey: "scan", shape: "scheduler", initialDesired: "on", reportIntervalMs: 10_000 }, at(0));
  const base = { moduleKey: "scan", pid: 4242, instanceId: "i-1" };
  check((await reportState(db, { ...base, operational: "running", inFlight: 1, observedAt: at(1) }, at(1))).applied, "a valid running report is applied", "running report rejected");
  check((await throwsCode(() => reportState(db, { ...base, operational: "idle", inFlight: 2, observedAt: at(2) }, at(2)))) === "invalid_report", "idle with in-flight work is an invalid report", "idle+inflight accepted");
  check((await throwsCode(() => reportState(db, { ...base, operational: "stopped", inFlight: 0, resources: [{ kind: "db_handle", id: "main", heldSince: at(0).toISOString() }], observedAt: at(2) }, at(2)))) === "invalid_report", "stopped while a releasable resource is held is invalid (never a false stopped)", "stopped+resource accepted");
  check((await throwsCode(() => reportState(db, { ...base, operational: "error", inFlight: 0, observedAt: at(2) }, at(2)))) === "invalid_report", "error without an error code is invalid", "error w/o code accepted");
  check((await throwsCode(() => reportState(db, { ...base, operational: "bogus" as never, inFlight: 0, observedAt: at(2) }, at(2)))) === "invalid_report", "unknown operational value is invalid", "bogus operational accepted");

  const view1 = await getModule(db, "scan", at(4));
  check(view1!.operational === "running" && view1!.stateDurationMs === 3000, "state duration is derived from state_since", `duration ${view1!.stateDurationMs}`);
  await reportState(db, { ...base, operational: "running", inFlight: 1, observedAt: at(5) }, at(5));
  check((await getModule(db, "scan", at(6)))!.stateDurationMs === 5000, "same state report keeps state_since (duration keeps growing)", "state_since reset on same-state report");

  // late report (RC-15): older observed_at is ignored
  const late = await reportState(db, { ...base, operational: "idle", inFlight: 0, observedAt: at(3) }, at(7));
  check(!late.applied && late.reason === "stale_observation" && (await getModule(db, "scan", at(7)))!.operational === "running", "a report older than the stored observation is ignored", "late report applied");

  // stale heartbeat -> error heartbeat_stale, never stopped; a real stopped report stays stopped
  const stale = await getModule(db, "scan", at(5 + 31)); // 3 x 10s = 30s window
  check(stale!.operational === "error" && stale!.error?.code === "heartbeat_stale" && stale!.reportedOperational === "running", "running with a heartbeat older than 3x interval reads as error heartbeat_stale", `stale view ${JSON.stringify(stale)}`);
  await reportState(db, { ...base, operational: "idle", inFlight: 0, observedAt: at(40) }, at(40));
  await setDesired(db, "scan", "off", "operator", at(41));
  await reportState(db, { ...base, operational: "stopped", inFlight: 0, observedAt: at(42) }, at(42));
  const stopped = await getModule(db, "scan", at(42 + 3600));
  check(stopped!.operational === "stopped" && stopped!.error === null, "a module that reported stopped stays stopped however old the report is (stale heartbeat != stopped)", `stopped view ${JSON.stringify(stopped)}`);

  // error report carries explicit reason, module, resource, holder
  await reportState(db, { ...base, operational: "error", inFlight: 1, error: { code: "drain_timeout", module: "scan", resource: "db_handle", holder: { pid: 99, command: "node x" }, detail: "waited 1200s" }, observedAt: at(50) }, at(50));
  const err = await getModule(db, "scan", at(51));
  check(err!.operational === "error" && err!.error?.code === "drain_timeout" && err!.error?.holder?.pid === 99, "drain_timeout is an error reason with module/resource/holder", `error view ${JSON.stringify(err)}`);
  await db.close();
}

// ── Stop / Start primitives (RC-6, RC-7, RC-8) ───────────────────────────────────────────────────────
{
  const db = await freshDb();
  for (const k of ["gmail-intake", "scan", "rank"]) await registerModule(db, { moduleKey: k, shape: "scheduler", initialDesired: "on" }, at(0));
  await registerModule(db, { moduleKey: "discovery", shape: "scheduler", initialDesired: "off" }, at(0));
  await registerModule(db, { moduleKey: "onboarding", shape: "pool", initialDesired: "on" }, at(0));

  const s1 = await stopAll(db, at(10));
  check(s1.created && JSON.stringify([...s1.snapshot].sort()) === JSON.stringify(["gmail-intake", "onboarding", "rank", "scan"]), "Stop snapshots exactly the modules that were ON", `snapshot ${s1.snapshot}`);
  const afterStop = await readModules(db, at(11));
  check(afterStop.every((m) => m.desired === "off") && afterStop.filter((m) => m.desiredSource === "stop_controller").length === 4, "Stop flips the snapshot modules to desired off with source stop_controller (discovery untouched)", "stop flips wrong");
  check(afterStop.find((m) => m.moduleKey === "scan")!.admissionReasons.join() === "stop_operation", "a module stopped by the controller reports admission reason stop_operation", "stop_operation reason missing");

  // double Stop must not overwrite the restore set (even if the set of ON modules changed)
  await setDesired(db, "gmail-intake", "on", "operator", at(12)); // operator override after the snapshot
  const s2 = await stopAll(db, at(13));
  check(!s2.created && s2.operationId === s1.operationId && JSON.stringify(s2.snapshot) === JSON.stringify(s1.snapshot), "second Stop is idempotent: same operation, same snapshot, nothing overwritten", `second stop ${JSON.stringify(s2)}`);
  const stillOn = await getModule(db, "gmail-intake", at(14));
  check(stillOn!.desired === "on" && stillOn!.changedSinceSnapshot === true, "double Stop does not undo an operator override; the read model exposes changed_since_snapshot", `override view ${JSON.stringify(stillOn)}`);

  // a module registered AFTER the snapshot, enabled manually; and a snapshot module turned off manually (no change) + one that was OFF
  await registerModule(db, { moduleKey: "retrieval-retry", shape: "scheduler", initialDesired: "off" }, at(15));
  await setDesired(db, "retrieval-retry", "on", "operator", at(16));
  await setDesired(db, "rank", "off", "operator", at(17)); // snapshot module, operator wrote OFF after snapshot
  check((await getModule(db, "rank", at(18)))!.changedSinceSnapshot === true, "an operator write of the same value after the snapshot still counts as changed", "same-value override not flagged");
  await setDesired(db, "discovery", "on", "operator", at(19)); // was OFF before Stop, enabled while stopped

  await setStopPhase(db, s1.operationId, "stopped", null, at(20));
  const st = await startAll(db, at(30));
  check(st.outcome === "started" && st.operationId === s1.operationId, "Start consumes the open operation", `start ${JSON.stringify(st)}`);
  const byKey = Object.fromEntries((await readModules(db, at(31))).map((m) => [m.moduleKey, m]));
  check(byKey["scan"].desired === "on" && byKey["scan"].desiredSource === "start_controller" && byKey["scan"].snapshotOutcome === "restored", "unchanged snapshot module is restored (source start_controller, outcome restored)", `scan ${JSON.stringify(byKey["scan"])}`);
  check(byKey["onboarding"].desired === "on" && byKey["onboarding"].snapshotOutcome === "restored", "onboarding restored", "onboarding not restored");
  check(byKey["gmail-intake"].desired === "on" && byKey["gmail-intake"].desiredSource === "operator" && byKey["gmail-intake"].snapshotOutcome === "kept_operator_override", "operator write after the snapshot wins: left as the operator set it, outcome kept_operator_override", `gmail ${JSON.stringify(byKey["gmail-intake"])}`);
  check(byKey["rank"].desired === "off" && byKey["rank"].snapshotOutcome === "kept_operator_override", "snapshot module the operator turned OFF stays OFF (not restored)", `rank ${JSON.stringify(byKey["rank"])}`);
  check(byKey["discovery"].desired === "on" && byKey["discovery"].desiredSource === "operator" && byKey["discovery"].snapshotOutcome === "kept_operator_override", "module OFF before Stop and enabled manually stays ON and is not counted as restored", `discovery ${JSON.stringify(byKey["discovery"])}`);
  check(byKey["retrieval-retry"].snapshotOutcome === "kept_operator_override" && byKey["retrieval-retry"].desired === "on", "module registered after the snapshot and enabled manually is left alone", `rr ${JSON.stringify(byKey["retrieval-retry"])}`);
  check(byKey["scan"].changedSinceSnapshot === false, "after Start there is no open snapshot, so changed_since_snapshot is false", "flag stale after Start");

  // Start again: no open snapshot -> typed no-op, nothing changes
  const again = await startAll(db, at(40));
  check(again.outcome === "no_snapshot", "Start with no open snapshot is a typed no-op (no_snapshot)", `second start ${JSON.stringify(again)}`);

  // a module OFF before Stop and untouched stays OFF (kept_off)
  const db2 = await freshDb();
  await registerModule(db2, { moduleKey: "a", shape: "scheduler", initialDesired: "on" }, at(0));
  await registerModule(db2, { moduleKey: "b", shape: "scheduler", initialDesired: "off" }, at(0));
  await stopAll(db2, at(1));
  await startAll(db2, at(2));
  const ab = Object.fromEntries((await readModules(db2, at(3))).map((m) => [m.moduleKey, m]));
  check(ab["a"].desired === "on" && ab["b"].desired === "off" && ab["b"].snapshotOutcome === "kept_off", "previously OFF module stays OFF after Start (kept_off)", `b ${JSON.stringify(ab["b"])}`);

  // Stop with nothing ON still creates a restorable (empty) snapshot; Start consumes it
  const db3 = await freshDb();
  await registerModule(db3, { moduleKey: "z", shape: "scheduler", initialDesired: "off" }, at(0));
  const e = await stopAll(db3, at(1));
  check(e.created && e.snapshot.length === 0, "Stop with nothing ON creates an empty snapshot", `empty stop ${JSON.stringify(e)}`);
  check((await startAll(db3, at(2))).outcome === "started", "and Start consumes it", "empty start");
  await db3.close();
  await db2.close();

  // atomicity: a failure inside Stop leaves neither snapshot nor flips (RC-6) — force failure with a trigger
  const db4 = await freshDb();
  await registerModule(db4, { moduleKey: "m1", shape: "scheduler", initialDesired: "on" }, at(0));
  await registerModule(db4, { moduleKey: "m2", shape: "scheduler", initialDesired: "on" }, at(0));
  await db4.exec("CREATE OR REPLACE FUNCTION scope_test_fail_second_flip() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.module_key = 'm2' THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$");
  await db4.exec("CREATE TRIGGER fail_second_flip BEFORE UPDATE OF desired ON runtime_modules FOR EACH ROW EXECUTE FUNCTION scope_test_fail_second_flip()");
  const failed = await throwsCode(() => stopAll(db4, at(1)));
  const ops = (await db4.query("SELECT COUNT(*) AS n FROM runtime_control_operations"))[0] as { n: number };
  const mods = await readModules(db4, at(2));
  check(failed !== null && ops.n === 0 && mods.every((m) => m.desired === "on"), "a failure mid-Stop rolls back snapshot and flips together (fault injection)", `failed=${failed} ops=${ops.n}`);
  await db4.exec("DROP TRIGGER fail_second_flip ON runtime_modules; DROP FUNCTION scope_test_fail_second_flip()");
  check((await stopAll(db4, at(3))).created, "Stop succeeds once the fault is gone", "stop after fault");
  await db4.close();

  // crash/restart between Stop and Start: a NEW connection sees the open operation and Start works (persisted, RC-8)
  const file = path.join(tmpDir, `rc-${dbCounter++}.db`);
  const w1 = new DbDriver(file);
  await registerModule(w1, { moduleKey: "p", shape: "scheduler", initialDesired: "on" }, at(0));
  await stopAll(w1, at(1));
  await w1.close();
  const w2 = new DbDriver(file);
  const re = await stopAll(w2, at(2));
  check(!re.created, "after a process restart the open Stop operation is recognized (double Stop stays idempotent)", "restart lost the snapshot");
  check((await startAll(w2, at(3))).outcome === "started" && (await getModule(w2, "p", at(4)))!.desired === "on", "and Start after the restart restores from the persisted snapshot", "restart start failed");
  await w2.close();
  await db.close();
}

// ── maintenance quiesce (RC-13): locks admission, never touches desired ─────────────────────────────
{
  const db = await freshDb();
  await registerModule(db, { moduleKey: "rank", shape: "scheduler", initialDesired: "on" }, at(0));
  const q = await acquireQuiesce(db, { kind: "maintenance", ownerPid: 111, ownerLabel: "backup", leaseMs: 60_000 }, at(1));
  const locked = await getModule(db, "rank", at(2));
  check(locked!.admission === "locked" && locked!.admissionReasons.join() === "maintenance" && locked!.desired === "on" && locked!.desiredSource === "migration", "quiesce locks admission (reason maintenance) without changing desired", `locked ${JSON.stringify(locked)}`);
  const expired = await getModule(db, "rank", at(1 + 61));
  check(expired!.admission === "open", "an expired quiesce lease no longer locks admission (a dead owner cannot lock forever)", "expired lease still locks");
  await releaseQuiesce(db, q, at(3));
  check((await getModule(db, "rank", at(4)))!.admission === "open", "released quiesce reopens admission", "release did not reopen");
  await db.close();
}

// ── client over the three runtime shapes, with the fence (RC-1, RC-3, RC-4) ─────────────────────────
{
  const db = await freshDb();
  const file = path.join(tmpDir, `rc-${dbCounter++}.db`);
  let opens = 0;
  const withDb = async <T,>(fn: (d: DbDriver) => Promise<T>): Promise<T> => {
    opens++;
    const d = new DbDriver(file);
    try { return await fn(d); } finally { await d.close(); }
  };
  await withDb(async (d) => { await d.exec("DELETE FROM runtime_modules"); });
  opens = 0;
  await withDb((d) => registerModule(d, { moduleKey: "onboarding", shape: "pool", initialDesired: "on" }, at(0)));
  await withDb((d) => registerModule(d, { moduleKey: "scan", shape: "scheduler", initialDesired: "on" }, at(0)));
  await withDb((d) => registerModule(d, { moduleKey: "expired-recheck", shape: "unit", hostModuleKey: "onboarding", initialDesired: "on" }, at(0)));

  let fenced = false;
  let clock = at(1);
  const mk = (moduleKey: string) => new RuntimeControlClient({ moduleKey, withDb, fenceActive: () => fenced, now: () => clock });
  const pool = mk("onboarding"), sched = mk("scan"), unit = mk("expired-recheck");

  // shape A (pool): admit -> work -> report running -> drain on Stop -> stopped with no resources
  check((await pool.admit()).admission === "open", "pool admits while desired on", "pool not admitted");
  pool.trackResource({ kind: "db_handle", id: "main" });
  const lane = pool.beginWork({ kind: "lane", id: "greenhouse" });
  await pool.report();
  check((await withDb((d) => getModule(d, "onboarding", clock)))!.operational === "running", "client reports running while work is in flight", "client running report");
  await withDb((d) => stopAll(d, clock));
  check((await pool.admit()).admission === "locked", "after Stop the pool is locked: takeNext must not dequeue", "pool still admitted after Stop");
  await pool.report();
  check((await withDb((d) => getModule(d, "onboarding", clock)))!.operational === "draining", "locked with in-flight work reports draining", "client draining report");
  pool.endWork(lane);
  await pool.report();
  check((await withDb((d) => getModule(d, "onboarding", clock)))!.operational === "draining", "locked, no work, but the db handle is still held -> still draining, not stopped", "stopped while handle held");
  pool.releaseResource("db_handle", "main");
  await pool.report();
  const poolStopped = await withDb((d) => getModule(d, "onboarding", clock));
  check(poolStopped!.operational === "stopped" && poolStopped!.resources.length === 0, "after the handle is released the pool reports stopped with no resources", `pool stopped ${JSON.stringify(poolStopped)}`);

  // unit module follows its host's lock even though its own desired is on (shape C)
  check((await unit.admit()).reasons.includes("host_locked"), "leased/unit worker is locked through its host", "unit not locked via host");

  // shape B (scheduler): occurrence gate through admit(), child as in-flight work
  await withDb((d) => startAll(d, clock));
  clock = at(2);
  check((await sched.admit()).admission === "open", "scheduler admitted again after Start", "scheduler locked after Start");
  const occ = sched.beginWork({ kind: "occurrence", id: "scan@2026-10-17T12:00" });
  check(sched.inFlight === 1, "client counts the occurrence as in-flight", "inFlight not counted");
  sched.endWork(occ);
  await sched.report();
  check((await withDb((d) => getModule(d, "scan", clock)))!.operational === "starting", "first report after boot is starting", "first report not starting");
  await sched.report();
  check((await withDb((d) => getModule(d, "scan", clock)))!.operational === "idle", "idle (desired on, no work) is reported without any Stop", "scheduler not idle");

  // RC-4: while fenced the client does not open the DB for admit() or for heartbeats
  fenced = true;
  opens = 0;
  const f = await sched.admit();
  await sched.heartbeat();
  check(f.admission === "locked" && f.reasons.includes("maintenance") && opens === 0, "fence active: admit() answers locked(maintenance) and heartbeat() writes nothing — zero DB opens", `opens=${opens} decision=${JSON.stringify(f)}`);
  // ...but in-flight completion still reports once, then goes quiet
  const w = sched.beginWork({ kind: "occurrence", id: "o2" });
  await sched.report();
  check(opens === 1, "fenced with in-flight work still reports (completing in-flight work may touch the DB)", `opens=${opens}`);
  sched.endWork(w);
  opens = 0;
  await sched.report();
  await sched.heartbeat();
  await sched.report();
  check(opens === 0, "fenced and in_flight reached 0: report()/heartbeat() open the DB zero times even though a final report is pending (RC-4)", `opens=${opens}`);
  const pending = await withDb((d) => getModule(d, "scan", clock));
  check(pending!.inFlight === 1, "while fenced the stored report is not updated (the pending final state stays in memory)", `stored inFlight=${pending!.inFlight}`);
  fenced = false;
  clock = at(3);
  await sched.admit(); // the module's loop re-reads admission once the fence is gone
  await sched.report();
  const published = await withDb((d) => getModule(d, "scan", clock));
  check(published!.inFlight === 0 && published!.operational === "idle", "after the fence lifts the next report publishes the pending final state", `published ${JSON.stringify(published)}`);
  fenced = false;
  await db.close();
}

fs.rmSync(tmpDir, { recursive: true, force: true });
