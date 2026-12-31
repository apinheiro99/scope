// routes/runtime-control.ts — canonical runtime-control monitoring (Taiga SCOPE Story #749 / Task #764, ADR-0075). The GET routes report the
// shared runtime-control state through src/runtime-control/monitor.ts and never reconstruct per-module semantics. The control-plane status (API /
// Web / MCP, Task #763) is a separate resource that never touches the database, so it answers even while the database is fenced.
// Task #765 adds the minimal action surface for the UI: POST /runtime-control/stop and /start only invoke the validated controller (#762).
import type { FastifyInstance } from "fastify";
import { readFence } from "../../maintenance/state.ts";
import { readRuntimeControlModel, type HolderInput } from "../../runtime-control/monitor.ts";
import { RuntimeControlError, requestStop, startScope } from "../../runtime-control/index.ts";
import { observeInBackground } from "../runtime-control-host.ts";
import { logApiEvent } from "../logging.ts";
import { controlPlaneStatus } from "../control-plane.ts";
import { getDriver } from "../db.ts";

export async function model() {
  const db = getDriver();
  const holders: HolderInput[] = [];
  return readRuntimeControlModel(db, { fence: readFence(), holders, controlPlane: controlPlaneStatus() });
}

export async function runtimeControlRoutes(app: FastifyInstance) {
  app.get("/runtime-control", async () => ({ status: "ok", data: await model() }));

  app.get("/runtime-control/modules", async () => {
    const m = await model();
    return { status: "ok", data: { generatedAt: m.generatedAt, summary: m.summary, modules: m.modules } };
  });

  app.get<{ Params: { key: string } }>("/runtime-control/modules/:key", async (req, reply) => {
    const m = await model();
    const found = m.modules.find((x) => x.moduleKey === req.params.key);
    if (!found) { reply.code(404); return { status: "error", reason: `unknown runtime-control module: ${req.params.key}` }; }
    return { status: "ok", data: { generatedAt: m.generatedAt, module: found } };
  });

  app.get("/runtime-control/control-plane", async () => ({ status: "ok", data: controlPlaneStatus() }));

  // Stop SCOPE: atomic snapshot-and-flip, then the drain is observed in the background. 202 = accepted; the progress is GET /runtime-control.
  app.post("/runtime-control/stop", async (_req, reply) => {
    const db = getDriver();
    let stop;
    try { stop = await requestStop(db); } catch (e) {
      if (e instanceof RuntimeControlError && e.code === "database_busy") { logApiEvent("runtime_control.stop_busy", "ERROR", e.message, { status: "failed" }); reply.code(503); return { status: "error", reason: e.message }; }
      throw e;
    }
    observeInBackground(getDriver, stop.operationId); // the ONE observer (host): no-op when one is already running
    logApiEvent("runtime_control.stop", "INFO", `stop requested (operation ${stop.operationId}, created=${stop.created})`, { status: "info" });
    reply.code(202);
    return { status: "ok", data: { operationId: stop.operationId, created: stop.created, phase: stop.phase, snapshot: stop.snapshot } };
  });

  // Start SCOPE: one transaction that restores only the modules that were ON before the Stop (an operator change since the Stop wins). No snapshot = 409.
  app.post("/runtime-control/start", async (_req, reply) => {
    let result;
    try { result = await startScope(getDriver()); } catch (e) {
      if (e instanceof RuntimeControlError && e.code === "database_busy") { logApiEvent("runtime_control.start_busy", "ERROR", e.message, { status: "failed" }); reply.code(503); return { status: "error", reason: e.message }; }
      throw e;
    }
    if (result.outcome === "no_snapshot") { reply.code(409); return { status: "error", reason: "nothing to start: no Stop snapshot is open" }; }
    logApiEvent("runtime_control.start", "INFO", `start applied (operation ${result.operationId})`, { status: "info" });
    return { status: "ok", data: result };
  });
}
