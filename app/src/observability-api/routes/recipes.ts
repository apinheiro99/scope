// routes/recipes.ts — Taiga SCOPE Task #662: read-only exposure of provider recipes (active version; board recipes also expose their draft/canary lifecycle).
// GET /recipes?provider=&status=   lists versions (spec included). Writes are not exposed: promotion stays in the governed store.
import type { FastifyInstance } from "fastify";
import { getDriver } from "../db.ts";
import { listRecipes } from "../../provider-recipe-store.ts";
import { recipeMetrics } from "../../recipe-metrics.ts";
import { RECIPE_STATUSES, type RecipeStatus } from "../../provider-recipe.ts";

export async function recipesRoutes(app: FastifyInstance) {
  // Per-recipe-version reading quality from persisted ladder evidence (drift shows as a falling understoodRate).
  app.get("/recipes/metrics", async (_req, reply) => {
    try {
      return { status: "ok", data: { metrics: await recipeMetrics(getDriver()) } };
    } catch (e) {
      app.log.error(e);
      reply.code(500);
      return { status: "error", reason: "recipe metrics unreadable" };
    }
  });

  app.get("/recipes", async (req, reply) => {
    const q = req.query as { provider?: string; status?: string };
    if (q.status !== undefined && !(RECIPE_STATUSES as readonly string[]).includes(q.status)) {
      reply.code(400);
      return { status: "error", reason: `status must be one of ${RECIPE_STATUSES.join("|")}` };
    }
    try {
      const recipes = await listRecipes(getDriver(), { provider: q.provider, status: q.status as RecipeStatus | undefined });
      return { status: "ok", data: { recipes, active: recipes.filter((r) => r.status === "active").map((r) => ({ provider: r.provider, board: r.board, version: r.version, id: r.id })) } };
    } catch (e) {
      app.log.error(e);
      reply.code(500);
      return { status: "error", reason: "recipes unreadable" };
    }
  });
}
