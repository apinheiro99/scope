// Rendered Stop / Start control of Observability over REAL canonical data: a temp database is driven through the validated controller (#762)
// into each scenario, read with the canonical read model (#764), serialised like the API does, and rendered.
// Needs the web tsconfig (JSX runtime + @/ alias): TSX_TSCONFIG_PATH=web/tsconfig.json node --import tsx --test <this file>.
// Under the plain `node --test` runner it skips instead of failing.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHermeticDb } from "../../support/hermetic-db.ts";
import { createRequire } from "node:module";

const req = createRequire(new URL("../../../web/package.json", import.meta.url));
const { createElement } = req("react");
const { renderToStaticMarkup } = req("react-dom/server");

let view: typeof import("../../../web/src/components/observability/scope-control.tsx") | null = null;
try {
  view = await import("../../../web/src/components/observability/scope-control.tsx");
} catch { view = null; }
const skip = view === null;

const hdb = createHermeticDb({ prefix: "scope-rc-ui-" });
const tmp = hdb.dir;
const keys = ["SCOPE_DB", "SCOPE_TRACKER_DB", "SCOPE_DATABASE_URL", "SCOPE_LOG_DIR", "SCOPE_LOG_STDOUT", "SCOPE_BACKUP_DIR"];
const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
process.env.SCOPE_TEST_DATABASE_URL = hdb.env.SCOPE_TEST_DATABASE_URL;
process.env.SCOPE_DB = hdb.path;
process.env.SCOPE_TRACKER_DB = hdb.path;
delete process.env.SCOPE_DATABASE_URL;
process.env.SCOPE_LOG_DIR = path.join(tmp, "logs");
process.env.SCOPE_LOG_STDOUT = "0";
process.env.SCOPE_BACKUP_DIR = path.join(tmp, "backups");

const dbm = await import("../../../src/observability-api/db.ts");
const rc = await import("../../../src/runtime-control/index.ts");
const d = dbm.getDriver();
const T = (s: number) => new Date(Date.parse("2026-10-17T12:00:00.000Z") + s * 1000);
const modelAt = async (s: number, extra: Record<string, unknown> = {}) =>
  JSON.parse(JSON.stringify(await rc.readRuntimeControlModel(d, { now: T(s), holders: [], controlPlane: { kind: "control_plane", stoppable: false, components: [{ name: "api", available: true, stoppable: false, holdsDatabase: true }, { name: "web", available: true, stoppable: false, holdsDatabase: false }, { name: "mcp", available: true, stoppable: false, holdsDatabase: false }] }, ...extra })));
const render = (model: unknown) => renderToStaticMarkup(createElement(view!.ScopeControl, { model, onChanged: async () => undefined }));

const mods = (await rc.readModules(d, T(0))).map((m) => m.moduleKey);
const [a, b, c] = mods;
// The scenarios run on the simulated clock T(); registration stamps the real clock. A module "registered after the Stop" is never restored (startAll),
// so pin registration to the simulated past or the Start-restore scenarios depend on the date the suite runs.
await d.exec("UPDATE runtime_modules SET registered_at = ?", [T(-60).toISOString()]);
await d.exec("UPDATE runtime_modules SET desired = 'on', desired_source = 'operator'");
await d.exec("UPDATE runtime_modules SET desired = 'off' WHERE module_key = ?", [c]); // one module that was OFF before the Stop
await d.exec("UPDATE runtime_modules SET desired_changed_at = ?", [T(-30).toISOString()]); // fixture changes predate the Stop on the simulated clock
for (const m of mods) await rc.reportState(d, { moduleKey: m, operational: m === c ? "stopped" : "running", inFlight: m === c ? 0 : 2, inFlightItems: m === c ? [] : [{ kind: "lane", id: `${m}-lane` }], resources: m === c ? [] : [{ kind: "db_handle", id: "main", heldSince: T(0).toISOString() }], pid: 1000, observedAt: T(1) }, T(1));

test("running: everything can be stopped, and there is nothing to start or explain", { skip }, async () => {
  const html = render(await modelAt(10));
  assert.match(html, /data-scope-state="running"/);
  assert.match(html, /data-testid="stop-scope"/);
  assert.doesNotMatch(html, /data-testid="(start-scope|scope-progress|external-holder|stop-confirm)"/);
});

test("Stop in progress: says how much work is still finishing, and Stop stays available", { skip }, async () => {
  await rc.stopAll(d, T(30));
  await rc.reportState(d, { moduleKey: a, operational: "draining", inFlight: 1, inFlightItems: [{ kind: "lane", id: "x" }], resources: [{ kind: "db_handle", id: "main", heldSince: T(0).toISOString() }], pid: 1000, observedAt: T(40) }, T(40));
  const model = await modelAt(60);
  const html = render(model);
  assert.match(html, /data-scope-state="stopping"/);
  assert.ok(html.includes(`${model.summary.inFlight} in progress.`), html);
  assert.match(html, /data-testid="stop-scope"/); // a repeated Stop only resumes the observation
});

test("a Stop that times out names the module, what it holds and who holds it", { skip }, async () => {
  const op = (await d.query<{ id: number }>("SELECT id FROM runtime_control_operations WHERE consumed_at IS NULL"))[0].id;
  await rc.setStopPhase(d, op, "failed", { code: "drain_timeout", module: a, resource: "db_handle:main", holder: { pid: 4242, command: "node worker.ts" }, detail: "still draining with 1 in flight" }, T(400));
  const html = render(await modelAt(401));
  assert.match(html, /role="alert"/);
  assert.ok(html.includes(`module ${a}`));
  assert.match(html, /held by pid 4242 \(node worker\.ts\)/);
});

test("fully stopped: only Start is offered, and it restores the modules that were on", { skip }, async () => {
  for (const m of mods) await rc.reportState(d, { moduleKey: m, operational: "stopped", inFlight: 0, observedAt: T(500) }, T(500));
  const op = (await d.query<{ id: number }>("SELECT id FROM runtime_control_operations WHERE consumed_at IS NULL"))[0].id;
  await rc.setStopPhase(d, op, "stopped", null, T(501));
  const html = render(await modelAt(502));
  assert.match(html, /data-testid="start-scope"/);
  assert.doesNotMatch(html, /data-testid="stop-scope"/);
  assert.ok(html.includes(`Start turns ${mods.length - 1} back on.`), html);
});

test("a module the operator re-enabled while stopped keeps that choice", { skip }, async () => {
  await rc.setDesired(d, b, "on", "operator", T(600));
  const html = render(await modelAt(601));
  assert.ok(html.includes(`Start turns ${mods.length - 2} back on.`), html);
  assert.ok(html.includes(`Changed since the stop and kept: ${b}.`), html);
});

test("another program holding the database is named while a Stop or Start is under way", { skip }, async () => {
  const html = render(await modelAt(610, { holders: [{ pid: 777, command: "python3 sync.py", module: null, resources: [] }] }));
  assert.match(html, /data-testid="external-holder"[^>]*>Another program is using the database: pid 777 \(python3 sync\.py\)/);
});

test("after Start the control waits for the modules to report back", { skip }, async () => {
  assert.equal((await rc.startScope(d, T(700))).outcome, "started");
  const html = render(await modelAt(701));
  assert.match(html, /data-testid="scope-progress"/);
  assert.match(html, /data-testid="stop-scope"/);
});

test.after(async () => {
  await dbm.closeDb();
  for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  await hdb.dispose();
});
