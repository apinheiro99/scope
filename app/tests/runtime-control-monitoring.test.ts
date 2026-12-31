// tests/runtime-control-monitoring.test.ts — Taiga SCOPE Story #749 / Task #764 (ADR-0075): the canonical runtime-control monitoring read model and its
// API routes. Everything comes from the shared runtime-control state; stale heartbeat, hung drain, never-reported modules, external holders, maintenance
// fence and quiesce are explicit; the control plane is reported separately; the API stays answerable with every work module stopped. Temp database only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pass, fail } from "./helpers.mjs";

const check = (ok: boolean, what: string, detail = "") => (ok ? pass(what) : fail(`${what}${detail ? ` — ${detail}` : ""}`));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scope-rc-monitor-"));
const keys = ["SCOPE_DB", "SCOPE_TRACKER_DB", "SCOPE_LOG_DIR", "SCOPE_LOG_STDOUT", "SCOPE_BACKUP_DIR"];
const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
process.env.SCOPE_DB = path.join(tmp, "scope-test");
process.env.SCOPE_TRACKER_DB = path.join(tmp, "scope-test");
process.env.SCOPE_LOG_DIR = path.join(tmp, "logs");
process.env.SCOPE_LOG_STDOUT = "0";
process.env.SCOPE_BACKUP_DIR = path.join(tmp, "backups");

const dbm = await import("../src/observability-api/db.ts");
dbm.resetDbForTests(); // the API db handle is process-wide: drop one an earlier in-process suite left pointing at another file (e.g. read-only)
const rc = await import("../src/runtime-control/index.ts");
const { buildServer } = await import("../src/observability-api/server.ts");

// Anchored one hour ahead of the real clock: modules are registered with the real clock at seed, and Start skips modules registered after the Stop (store.ts startAll), so a fixed past date silently emptied every Start.
const BASE_MS = Date.now() + 3_600_000;
const T = (s: number) => new Date(BASE_MS + s * 1000);
let app: ReturnType<typeof buildServer> | null = null;
try {
  const d = dbm.getDriver();
  const mods = await rc.readModules(d, T(0));
  check(mods.length === 4, "(precondition) the seeded registry has the four canonical scheduler modules", String(mods.length));
  const [a, b, c, e] = mods.map((m) => m.moduleKey);
  await d.exec("UPDATE runtime_modules SET desired = 'on', desired_source = 'operator'");

  console.log("\ncanonical model from shared state");
  await rc.reportState(d, { moduleKey: a, operational: "running", inFlight: 2, inFlightItems: [{ kind: "posting", id: "7" }], resources: [{ kind: "db_handle", id: "main", heldSince: T(0).toISOString() }], pid: 4242, observedAt: T(1) }, T(1));
  await rc.reportState(d, { moduleKey: b, operational: "idle", inFlight: 0, pid: 4243, observedAt: T(1) }, T(1));
  const m1 = await rc.readRuntimeControlModel(d, { now: T(10) });
  const ma = m1.modules.find((m) => m.moduleKey === a)!;
  check(ma.desired === "on" && ma.admission === "open" && ma.operational === "running" && ma.inFlight === 2 && ma.resources[0]?.kind === "db_handle" && ma.stateDurationMs !== null && ma.stateDurationMs >= 9000, "a module exposes desired, admission, operational, in-flight, generic resources and duration in state");
  check(m1.scope.state === "running" && m1.stop === null, "with no open operation the scope is running and there is no Stop operation");
  check(m1.summary.modules === mods.length && m1.summary.inFlight === 2 && m1.summary.byOperational.running === 1 && m1.summary.byOperational.idle === 1, "summary counters come from the same read");
  const sameAsStore = await rc.readModules(d, T(10));
  check(JSON.stringify(m1.modules.map(({ attention: _a, ...rest }) => rest)) === JSON.stringify(sameAsStore), "module fields are exactly the store's ModuleView (nothing reconstructed per module)");

  console.log("\nexplicit attention: never reported, stale heartbeat, module error, hung drain");
  const never = m1.modules.find((m) => m.moduleKey === c)!;
  check(never.operational === null && never.attention.some((x) => x.code === "never_reported"), "a registered module that never reported is explicit, not guessed");
  const stale = await rc.readRuntimeControlModel(d, { now: T(10_000) });
  const sa = stale.modules.find((m) => m.moduleKey === a)!;
  check(sa.operational === "error" && sa.error?.code === "heartbeat_stale" && sa.attention.some((x) => x.code === "heartbeat_stale"), "a stale heartbeat reads as an explicit error with heartbeat_stale");
  const fencedStale = await rc.readRuntimeControlModel(d, { now: T(10_000), fence: { active: true, stale: false, lock: { operationId: "op1", kind: "backup", origin: "scheduled", pid: 99, startedAt: T(9_990).toISOString() } } });
  const fsa = fencedStale.modules.find((m) => m.moduleKey === a)!;
  check(fsa.fenceSuppressed && !fsa.attention.some((x) => x.code === "heartbeat_stale"), "under the maintenance fence an old report is fence-suppressed, not reported as a crash");
  await rc.reportState(d, { moduleKey: e, operational: "error", inFlight: 0, error: { code: "module_error", module: e, detail: "boom" }, observedAt: T(20) }, T(20));
  const withErr = await rc.readRuntimeControlModel(d, { now: T(25) });
  check(withErr.modules.find((m) => m.moduleKey === e)!.attention.some((x) => x.code === "module_error" && x.detail === "boom"), "a module-reported error carries its explicit reason");

  console.log("\nStop operation, snapshot metadata, hung drain");
  await rc.stopAll(d, T(30));
  const draining = await rc.readRuntimeControlModel(d, { now: T(30 + 300) });
  check(draining.scope.state === "stopping" && draining.stop?.phase === "stopping" && draining.stop.snapshot.count === mods.length && draining.stop.snapshot.modules.includes(a), "an open Stop shows its phase and snapshot metadata (the modules Start will restore)");
  const hung = draining.modules.find((m) => m.moduleKey === a)!;
  check(hung.desired === "off" && hung.admission === "locked" && hung.attention.some((x) => x.code === "hung") || hung.operational === "error", "a module that is still running long after being turned off is explicit (hung or its stale heartbeat)");
  await rc.reportState(d, { moduleKey: b, operational: "draining", inFlight: 1, pid: 4243, observedAt: T(35) }, T(35));
  const hungNow = await rc.readRuntimeControlModel(d, { now: T(60), hungAfterMs: 10_000 });
  check(hungNow.modules.find((m) => m.moduleKey === b)!.attention.some((x) => x.code === "hung"), "a module still draining past the hung limit with a fresh heartbeat is reported as hung");
  const op = await d.query<{ id: number }>("SELECT id FROM runtime_control_operations WHERE consumed_at IS NULL");
  await rc.setStopPhase(d, op[0].id, "failed", { code: "drain_timeout", module: a, resource: "db_handle:main", detail: "still running" }, T(340));
  const failed = await rc.readRuntimeControlModel(d, { now: T(341) });
  check(failed.scope.state === "stop_failed" && failed.stop?.error?.code === "drain_timeout" && failed.stop.error.module === a, "a failed Stop is explicit with its module / resource");

  console.log("\nthe API is usable while every work module is stopped");
  for (const m of await rc.readModules(d, T(400))) await rc.reportState(d, { moduleKey: m.moduleKey, operational: "stopped", inFlight: 0, observedAt: T(400) }, T(400));
  await rc.setStopPhase(d, op[0].id, "stopped", null, T(401));
  app = buildServer();
  const full = await app.inject({ method: "GET", url: "/runtime-control" });
  const body = full.json() as { status: string; data: Awaited<ReturnType<typeof rc.readRuntimeControlModel>> };
  check(full.statusCode === 200 && body.data.scope.state === "stopped" && body.data.modules.every((m) => m.desired === "off" && m.operational === "stopped" && m.admission === "locked"), "GET /runtime-control answers with every work module stopped and shows the scope stopped");
  const list = await app.inject({ method: "GET", url: "/runtime-control/modules" });
  const one = await app.inject({ method: "GET", url: `/runtime-control/modules/${a}` });
  const unknown = await app.inject({ method: "GET", url: "/runtime-control/modules/nope" });
  check(list.statusCode === 200 && (list.json() as { data: { modules: unknown[] } }).data.modules.length === mods.length, "GET /runtime-control/modules lists the work modules");
  check(one.statusCode === 200 && (one.json() as { data: { module: { moduleKey: string } } }).data.module.moduleKey === a && unknown.statusCode === 404, "GET /runtime-control/modules/:key returns one module; an unknown key is a 404");

  console.log("\ncontrol plane separate, maintenance, external holders, no secrets");
  const cp = body.data.controlPlane as { kind: string; stoppable: boolean; components: { name: string; stoppable: boolean }[] };
  check(cp.kind === "control_plane" && cp.stoppable === false && cp.components.length === 3 && !body.data.modules.some((m) => /^(api|web|mcp)$/.test(m.moduleKey)), "the control plane is reported under its own key and is not among the stoppable modules");
  const cpOnly = await app.inject({ method: "GET", url: "/runtime-control/control-plane" });
  check(cpOnly.statusCode === 200 && (cpOnly.json() as { data: { kind: string } }).data.kind === "control_plane", "GET /runtime-control/control-plane answers on its own (no database access)");
  await rc.acquireQuiesce(d, { kind: "maintenance", ownerPid: 555, ownerLabel: "backup", leaseMs: 60_000 }, T(402));
  const maint = await rc.readRuntimeControlModel(d, {
    now: T(403),
    fence: { active: true, stale: false, lock: { operationId: "op9", kind: "restore", origin: "manual", pid: 555, startedAt: T(402).toISOString() } },
    holders: [
      { pid: 777, command: "/usr/bin/python3 /opt/tool/sync.py --token=not-a-SECRET123", module: null, resources: [] },
      { pid: 4242, command: "node scan-scheduler.ts", module: a, resources: ["db_handle"] },
    ],
  });
  check(maint.maintenance.fence.active && maint.maintenance.fence.kind === "restore" && maint.maintenance.quiesce.length === 1 && maint.maintenance.quiesce[0].ownerLabel === "backup", "the maintenance fence and the quiesce lease are visible");
  check(maint.modules.every((m) => m.admissionReasons.includes("maintenance")), "every module is locked for maintenance while the lease is active");
  check(maint.externalHolders.probed && maint.externalHolders.holders.length === 1 && maint.externalHolders.holders[0].pid === 777, "a database holder that is not a runtime-control module is reported as external");
  check(!JSON.stringify(maint).includes("SECRET123") && maint.externalHolders.holders[0].command === "python3 sync.py", "a holder's command line is reduced to executable and script (no arguments, no secrets)");
  const noProbe = await rc.readRuntimeControlModel(d, { now: T(403) });
  check(noProbe.externalHolders.probed === false, "when the holder probe did not run, the model says so instead of reporting an empty list as fact");

  console.log("\nStart progress and existing endpoints");
  await rc.releaseQuiesce(d, 1, T(404));
  const started = await rc.startScope(d, T(410));
  check(started.outcome === "started", "(precondition) Start restores the snapshot");
  const after = await rc.readRuntimeControlModel(d, { now: T(411) });
  check(after.scope.state === "running" && after.start.operationId !== null && after.start.modules.length === mods.length && after.start.modules.every((m) => m.outcome === "restored"), "the last Start's per-module outcomes are visible");
  check(after.start.partial, "restored modules that have not reported back yet keep the Start visibly partial");
  const health = await app.inject({ method: "GET", url: "/health" });
  const sched = await app.inject({ method: "GET", url: "/schedulers" });
  check(health.statusCode === 200 && sched.statusCode === 200, "existing endpoints keep answering", `${health.statusCode}/${sched.statusCode}`);

  console.log("\nStop / Start actions invoke the validated controller (Task #765)");
  const post = async (url: string) => app!.inject({ method: "POST", url });
  const noSnapshot = await post("/runtime-control/start");
  check(noSnapshot.statusCode === 409, "Start with no Stop snapshot is a 409, nothing changes", String(noSnapshot.statusCode));
  // earlier sections used fake clocks: reset provenance to a time before the real Stop so only this section's operator change counts
  await d.exec("UPDATE runtime_modules SET desired = 'on', desired_source = 'operator', desired_changed_at = '2020-01-01T00:00:00.000Z'");
  await d.exec("UPDATE runtime_modules SET desired = 'off' WHERE module_key = ?", [c]); // OFF before the Stop
  for (const m of await rc.readModules(d)) await rc.reportState(d, { moduleKey: m.moduleKey, operational: "stopped", inFlight: 0 }); // idle modules, reporting now
  const stopRes = await post("/runtime-control/stop");
  const stopBody = stopRes.json() as { data: { created: boolean; snapshot: string[] } };
  check(stopRes.statusCode === 202 && stopBody.data.created && !stopBody.data.snapshot.includes(c) && stopBody.data.snapshot.length === mods.length - 1, "POST /runtime-control/stop snapshots only the ON modules and answers 202");
  const again = await post("/runtime-control/stop");
  check(again.statusCode === 202 && (again.json() as { data: { created: boolean } }).data.created === false, "a repeated Stop is idempotent (same operation, no second snapshot)");
  let seen = "";
  for (let i = 0; i < 40 && seen !== "stopped"; i++) { await new Promise((r) => setTimeout(r, 250)); seen = ((await app!.inject({ method: "GET", url: "/runtime-control" })).json() as { data: { scope: { state: string } } }).data.scope.state; }
  check(seen === "stopped", "the drain is observed in the background until every module reports stopped", seen);
  await rc.setDesired(d, b, "on", "operator"); // the operator re-enables one module while SCOPE is stopped
  const startRes = await post("/runtime-control/start");
  const out = (startRes.json() as { data: { outcome: string; outcomes: Record<string, string> } }).data;
  check(startRes.statusCode === 200 && out.outcome === "started" && out.outcomes[c] === "kept_off" && out.outcomes[b] === "kept_operator_override" && out.outcomes[a] === "restored", "POST /runtime-control/start restores only prior-ON modules and respects the operator's later choice", JSON.stringify(out));
  check((await post("/runtime-control/start")).statusCode === 409, "a second Start has nothing to restore (409)");
} finally {
  await app?.close();
  await dbm.closeDb();
  for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  fs.rmSync(tmp, { recursive: true, force: true });
}
