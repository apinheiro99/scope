// tests/control-plane-lifecycle.test.ts — Taiga SCOPE Story #749 / Task #763 (ADR-0075 RC-14): the always-available control plane (API / Web / MCP)
// releases its database connection when idle (and, as before, when another process holds the maintenance fence), reopens it lazily on use, stays able
// to read and operate runtime control while every work module is stopped, and is never a stoppable module. Temp database only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pass, fail } from "./helpers.mjs";

const check = (ok: boolean, what: string, detail = "") => (ok ? pass(what) : fail(`${what}${detail ? ` — ${detail}` : ""}`));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scope-control-plane-"));
const keys = ["SCOPE_DB", "SCOPE_TRACKER_DB", "SCOPE_LOG_DIR", "SCOPE_LOG_STDOUT", "SCOPE_BACKUP_DIR", "SCOPE_API_DB_IDLE_MS"];
const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
process.env.SCOPE_DB = path.join(tmp, "scope-test");
process.env.SCOPE_TRACKER_DB = path.join(tmp, "scope-test");
process.env.SCOPE_LOG_DIR = path.join(tmp, "logs");
process.env.SCOPE_LOG_STDOUT = "0";
process.env.SCOPE_BACKUP_DIR = path.join(tmp, "backups");

const dbm = await import("../src/observability-api/db.ts");
const { controlPlaneStatus } = await import("../src/observability-api/control-plane.ts");
const rc = await import("../src/runtime-control/index.ts");
const { buildServer } = await import("../src/observability-api/server.ts");

let stopWatcher: (() => void) | null = null;
try {
  console.log("\nidle release and lazy reopen");
  dbm.getDriver();
  check(dbm.dbIsOpen() && dbm.dbHandleState().state === "open", "(precondition) the API holds its connection after use");
  stopWatcher = dbm.startFenceWatcher(20, { idleMs: 150 });
  await sleep(500);
  check(!dbm.dbIsOpen() && dbm.dbHandleState().state === "released" && dbm.dbHandleState().releasedBecause === "idle", "an idle API releases scope-test (reason idle)");
  dbm.beginRequest();
  const again = (await dbm.getDriver().query<{ n: number }>("SELECT COUNT(*) AS n FROM runtime_modules"))[0];
  check(dbm.dbIsOpen() && again.n === 4, "the next use reopens it lazily and reads the data");
  dbm.endRequest();
  dbm.beginRequest();
  await sleep(500);
  check(dbm.dbIsOpen(), "a request in flight keeps the connection even past the idle window");
  dbm.endRequest();
  await sleep(500);
  check(!dbm.dbIsOpen(), "once the request ends and the API is idle again the connection is released");

  console.log("\nthe control plane operates runtime control while work modules are stopped");
  dbm.beginRequest();
  const d = dbm.getDriver();
  await d.exec("UPDATE runtime_modules SET desired = 'on', desired_source = 'operator'"); // everything ON, as in production use
  // Anchored one hour ahead of the real clock: modules are registered with the real clock at seed, and Start skips modules registered after the Stop (store.ts startAll), so a fixed past date silently restores nothing.
  const BASE_MS = Date.now() + 3_600_000;
  const T = (s: number) => new Date(BASE_MS + s * 1000);
  for (const m of await rc.readModules(d, T(0))) {
    await rc.reportState(d, { moduleKey: m.moduleKey, operational: "stopped", inFlight: 0, inFlightItems: [], resources: [], pid: 1, observedAt: T(1) }, T(1));
  }
  const { stop, observation } = await rc.stopScope(d, { now: () => T(60), sleep: async () => undefined, pollMs: 1, drainTimeoutMs: 10 });
  check(stop.created && observation.phase === "stopped", "Stop SCOPE completes through the API's own connection");
  dbm.endRequest();
  await sleep(500); // the API goes idle with every work module stopped
  check(!dbm.dbIsOpen(), "the idle API holds no connection while every work module is stopped");
  dbm.beginRequest(); // held like an API request: the idle watcher must not close the pool between these queries
  const mods = await rc.readModules(dbm.getDriver(), T(120));
  check(mods.length === 4 && mods.every((m) => m.desired === "off" && m.admission === "locked"), "the control plane still reads runtime control after reopening: every work module is OFF and locked");
  const started = await rc.startScope(dbm.getDriver(), T(130));
  check(started.outcome === "started" && Object.values(started.outcome === "started" ? started.outcomes : {}).every((o) => o === "restored"), "Start SCOPE is still available after Stop (restores the snapshot)");
  const after = await rc.readModules(dbm.getDriver(), T(131));
  check(after.every((m) => m.desired === "on"), "the modules are back ON through the control plane");

  console.log("\nnot a stoppable module");
  const registry = (await rc.readModules(dbm.getDriver(), T(140))).map((m) => m.moduleKey);
  const snapshot = (await dbm.getDriver().query<{ snapshot: string }>("SELECT snapshot FROM runtime_control_operations ORDER BY id DESC LIMIT 1"))[0].snapshot;
  check(!registry.some((k) => /^(api|web|mcp)$/.test(k)) && !/"(api|web|mcp)"/.test(snapshot), "API / Web / MCP are not in runtime_modules nor in the Stop snapshot");
  let rejected = 0;
  for (const k of ["api", "web", "mcp"]) { try { await rc.setDesired(dbm.getDriver(), k, "off", "operator"); } catch (e) { if ((e as { code?: string }).code === "unknown_module") rejected++; } }
  check(rejected === 3, "there is no toggle: turning API / Web / MCP off is rejected as an unknown module");
  dbm.endRequest();

  console.log("\ncontrol-plane status is reported separately");
  await sleep(500);
  const status = controlPlaneStatus();
  const byName = Object.fromEntries(status.components.map((c) => [c.name, c]));
  check(status.kind === "control_plane" && status.stoppable === false && status.components.length === 3 && status.components.every((c) => c.available && c.stoppable === false), "control-plane status lists API / Web / MCP as always available and non-stoppable");
  check(byName.api.holdsDatabase && byName.api.database?.state === "released" && byName.api.database.releasedBecause === "idle" && !byName.web.holdsDatabase && !byName.mcp.holdsDatabase, "only the API holds the database, and it reports the idle release; Web / MCP hold none");
  check(!status.components.some((c) => registry.includes(c.name)), "control-plane components and work modules are disjoint sets");

  console.log("\nexisting API behavior is preserved");
  const app = buildServer();
  await sleep(300);
  const health = await app.inject({ method: "GET", url: "/health" });
  const sched = await app.inject({ method: "GET", url: "/schedulers" });
  check(health.statusCode === 200 && sched.statusCode === 200, "after an idle release the API still answers health and a database-backed route (lazy reopen)", `${health.statusCode}/${sched.statusCode}`);
  await app.close();
} finally {
  stopWatcher?.();
  await dbm.closeDb();
  for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  fs.rmSync(tmp, { recursive: true, force: true });
}
