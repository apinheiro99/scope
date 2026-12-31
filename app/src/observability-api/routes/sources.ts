// routes/sources.ts — aggregate source/discovery registry health (Task #239) plus, since Story #196, the
// registry lifecycle and the ATS Source Discovery candidates. Promotion is an explicit command
// (src/ats-source-discovery.ts promote); the only HTTP write is the Health fix that turns dead job boards off. SQL lives in lib/read/sources.ts.
import type { FastifyInstance } from "fastify";
import { getDriver } from "../db.ts";
import { disableDeadSources } from "../../lib/read/pipeline-components.ts";
import { getSourcesSummaryAsync, listSourceCandidatesAsync, REGISTRY_STATUSES } from "../../lib/read/sources.ts";

/** The /sources read model, shared by the route and the screen snapshots. Throws when the table is unreadable. */
export async function readSourcesEnvelope() {
  const summary = await getSourcesSummaryAsync(getDriver());
  if (summary.total === 0) return { status: "no_data" as const, reason: "sources table is empty" };
  return {
    status: "ok" as const,
    data: {
      total: summary.total,
      byProvider: summary.byProvider,
      byScanStatus: summary.byScanStatus,
      byRegistryStatus: summary.byRegistryStatus,
      enabledCount: summary.enabledCount,
      promotableCount: summary.promotableCount,
      lastDiscoveryRun: summary.lastDiscoveryRun,
    },
  };
}

export async function sourcesRoutes(app: FastifyInstance) {
  app.post("/sources/disable-dead", async () => ({ status: "ok", data: { disabled: await disableDeadSources(getDriver()) } }));

  app.get("/sources", async () => {
    try {
      return await readSourcesEnvelope();
    } catch (err) {
      app.log.error(err);
      return { status: "error", reason: "sources table unreadable" };
    }
  });

  app.get<{ Querystring: { status?: string; limit?: string } }>("/sources/candidates", async (req, reply) => {
    const status = req.query.status ?? "proposed";
    if (!(REGISTRY_STATUSES as readonly string[]).includes(status)) {
      reply.code(400);
      return { status: "error", reason: `status must be one of ${REGISTRY_STATUSES.join(", ")}` };
    }
    const limit = Math.min(Math.max(Number(req.query.limit ?? 50) || 50, 1), 200);
    try {
      const candidates = await listSourceCandidatesAsync(getDriver(), status, limit);
      return { status: "ok", data: { registryStatus: status, limit, candidates } };
    } catch (err) {
      app.log.error(err);
      return { status: "error", reason: "sources table unreadable" };
    }
  });
}
