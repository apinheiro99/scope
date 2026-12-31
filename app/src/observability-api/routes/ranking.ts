// routes/ranking.ts — Taiga Story #195 (Task #224): the current ranking, served from the read model
// (lib/read/ranking.ts), never from stdout. Same ok / no_data / error envelope as /postings.
import type { FastifyInstance } from "fastify";
import { getDriver } from "../db.ts";
import { getPostingMatchAsync, getRankingSummaryAsync, listRankingAsync, MAX_LIMIT, RANKING_SORTS, type RankingSort } from "../../lib/read/ranking.ts";

type Query = Record<string, string | undefined>;

function intParam(raw: string | undefined, name: string, min: number, max: number): number | undefined | string {
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) return `${name} must be an integer between ${min} and ${max}`;
  return n;
}

export async function rankingRoutes(app: FastifyInstance) {
  app.get("/ranking", async (req, reply) => {
    const query = req.query as Query;
    if (query.sort && !RANKING_SORTS.includes(query.sort as RankingSort)) {
      reply.code(400);
      return { status: "error", reason: `unknown sort "${query.sort}" (allowed: ${RANKING_SORTS.join(", ")})` };
    }
    if (query.scored !== undefined && query.scored !== "true" && query.scored !== "false") {
      reply.code(400);
      return { status: "error", reason: 'scored must be "true" or "false"' };
    }
    const limit = intParam(query.limit, "limit", 1, MAX_LIMIT);
    const offset = intParam(query.offset, "offset", 0, Number.MAX_SAFE_INTEGER);
    const minPercent = intParam(query.minPercent, "minPercent", 0, 100);
    for (const v of [limit, offset, minPercent]) {
      if (typeof v === "string") {
        reply.code(400);
        return { status: "error", reason: v };
      }
    }
    try {
      const page = await listRankingAsync(getDriver(), {
        scored: query.scored === undefined ? undefined : query.scored === "true",
        minPercent: minPercent as number | undefined,
        q: query.q,
        sort: query.sort as RankingSort | undefined,
        limit: limit as number | undefined,
        offset: offset as number | undefined,
      });
      if (page.total === 0 && !query.scored && !query.minPercent && !query.q) {
        return { status: "no_data", reason: "postings table is empty" };
      }
      return { status: "ok", data: page };
    } catch (err) {
      app.log.error(err);
      return { status: "error", reason: "ranking unreadable" };
    }
  });

  app.get<{ Params: { postingId: string } }>("/ranking/:postingId", async (req, reply) => {
    const postingId = intParam(req.params.postingId, "postingId", 1, Number.MAX_SAFE_INTEGER);
    if (typeof postingId !== "number") {
      reply.code(400);
      return { status: "error", reason: "postingId must be a positive integer" };
    }
    const match = await getPostingMatchAsync(getDriver(), postingId);
    return match ? { status: "ok", data: match } : { status: "no_data", reason: `posting #${postingId} has no match with the active resume yet` };
  });

  app.get("/ranking/summary", async () => {
    try {
      const summary = await getRankingSummaryAsync(getDriver());
      if (summary.postings === 0) return { status: "no_data", reason: "postings table is empty" };
      return { status: "ok", data: summary };
    } catch (err) {
      app.log.error(err);
      return { status: "error", reason: "ranking unreadable" };
    }
  });
}
