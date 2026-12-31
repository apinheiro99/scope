// routes/rank-runs.ts — Task #239: aggregate scoring/rank-run signals.
// Aggregation SQL lives in lib/read/rank-runs.ts (Task #17) — this handler
// only shapes the HTTP response.
import type { FastifyInstance } from "fastify";
import { getDriver } from "../db.ts";
import { getRankRunsSummaryAsync } from "../../lib/read/rank-runs.ts";

/** The /rank-runs read model, shared by the route and the screen snapshots. Throws when the table is unreadable. */
export async function readRankRunsEnvelope() {
  const summary = await getRankRunsSummaryAsync(getDriver());
  if (summary.total === 0 && summary.lastCheckedAt === null) {
    return { status: "no_data" as const, reason: "no scoring history and no current scores" };
  }
  return { status: "ok" as const, data: summary };
}

export async function rankRunsRoutes(app: FastifyInstance) {
  app.get("/rank-runs", async () => {
    try {
      return await readRankRunsEnvelope();
    } catch (err) {
      app.log.error(err);
      return { status: "error", reason: "scoring_runs table unreadable" };
    }
  });
}
