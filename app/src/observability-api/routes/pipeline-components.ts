// routes/pipeline-components.ts - Taiga Story #198: the operational view of the
// eight canonical pipeline components (+ the scheduler heartbeat as
// Infrastructure). SQL lives in lib/read/pipeline-components.ts.
import type { FastifyInstance } from "fastify";
import { getDriver } from "../db.ts";
import { getPipelineComponentsAsync } from "../../lib/read/pipeline-components.ts";

export async function pipelineComponentsRoutes(app: FastifyInstance) {
  app.get("/pipeline/components", async () => {
    try {
      return { status: "ok", data: await getPipelineComponentsAsync(getDriver()) };
    } catch (err) {
      app.log.error(err);
      return { status: "error", reason: "pipeline components unreadable" };
    }
  });
}
