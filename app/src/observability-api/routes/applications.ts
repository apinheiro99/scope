// routes/applications.ts — Taiga SCOPE Task #839 (Story #836, Issue #834): the canonical application facts, served from the
// read model (lib/read/applications.ts) over PostgreSQL. data/applications.md is an export-only view and is never read.
// Same ok / no_data / error envelope as /postings and /ranking.
import type { FastifyInstance } from "fastify";
import { getDriver } from "../db.ts";
import { listApplicationsAsync } from "../../lib/read/applications.ts";

export async function applicationsRoutes(app: FastifyInstance) {
  app.get("/applications", async () => {
    try {
      const items = await listApplicationsAsync(getDriver());
      if (items.length === 0) return { status: "no_data", reason: "applications table is empty" };
      return { status: "ok", data: { items, total: items.length } };
    } catch (err) {
      app.log.error(err);
      return { status: "error", reason: "applications unreadable" };
    }
  });
}
