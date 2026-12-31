// Canonical read-only construction of lane strategy/routing context for queues, workers and UI.
import type { DbDriver } from "./db/driver.ts";
import { dueBoardRecipePostingIds, getRunningRun, listSteps } from "./onboarding-orchestrator.ts";
import { onboardingScopeOf } from "./onboarding-eligibility-store.ts";
import { hasBuiltInFetchCapability, hasBuiltInReadCapability, resolveStrategy, type Group, type Strategy } from "./onboarding-strategy.ts";
import { laneTrustState, routeLane } from "./lane-strategy-router.ts";
import { getActiveRecipe, listRecipes } from "./provider-recipe-store.ts";
import { laneStateOf, listLanes, peekRouteOf, routeOf } from "./lane-strategy-catalog.ts";

export async function laneStrategy(db: DbDriver, lane: string, nowIso: string = new Date().toISOString(), readOnly = false): Promise<Strategy> {
  const state = await laneStateOf(db, lane);
  const recipe = (await getActiveRecipe(db, lane, "")) ?? null;
  const route = readOnly ? await peekRouteOf(db, lane) : await routeOf(db, lane);
  return resolveStrategy({
    lane, laneRecipe: recipe ? { id: recipe.id, version: recipe.version } : null,
    builtInRead: hasBuiltInReadCapability(lane), builtInFetch: hasBuiltInFetchCapability(lane), laneState: state, route,
  });
}

export async function laneStrategies(db: DbDriver, lanes: readonly string[]): Promise<Map<string, Strategy>> {
  const wanted = new Set(lanes);
  if (wanted.size === 0) return new Map();
  const [catalog, recipes] = await Promise.all([listLanes(db), listRecipes(db, { status: "active" })]);
  const catalogOf = new Map(catalog.map((e) => [e.lane, e]));
  const recipeOf = new Map(recipes.filter((r) => r.board === "" && wanted.has(r.provider)).map((r) => [r.provider, r]));
  const out = new Map<string, Strategy>();
  for (const lane of wanted) {
    const e = catalogOf.get(lane);
    const recipe = recipeOf.get(lane) ?? null;
    const adapterKnown = hasBuiltInFetchCapability(lane);
    const route = e?.lifecycle === "blocked" ? "none" : adapterKnown ? "execution" : routeLane(e ? { lifecycle: e.lifecycle, strategyKind: e.strategyKind } : null);
    const laneState = e?.lifecycle === "blocked" ? "blocked" : adapterKnown ? "onboarded" : e ? laneTrustState(e.lifecycle, e.currentRunId !== null) : "pending";
    out.set(lane, resolveStrategy({
      lane, laneRecipe: recipe ? { id: recipe.id, version: recipe.version } : null,
      builtInRead: hasBuiltInReadCapability(lane), builtInFetch: hasBuiltInFetchCapability(lane), laneState, route,
    }));
  }
  return out;
}

export async function laneGroup(db: DbDriver, lane: string, nowIso: string = new Date().toISOString()): Promise<Group> {
  return (await laneStrategy(db, lane, nowIso)).group;
}

export async function postingLaneOf(db: DbDriver, postingId: number): Promise<string | null> {
  const retry = (await db.query<{ provider: string }>("SELECT provider FROM retrieval_retries WHERE posting_id = ?", [postingId]))[0];
  if (retry) return onboardingScopeOf(`https://${retry.provider}/`).provider;
  const source = (await db.query<{ url: string }>(
    "SELECT canonical_url AS url FROM posting_sources WHERE posting_id = ? AND canonical_url IS NOT NULL ORDER BY id LIMIT 1", [postingId]))[0];
  return source ? onboardingScopeOf(source.url).provider : null;
}

export async function nextActionOf(db: DbDriver, lane: string, nowIso: string): Promise<string> {
  const run = await getRunningRun(db, lane);
  if (run) {
    const open = (await listSteps(db, run.id)).find((s) => s.status === "planned");
    return open ? `resume_step:${open.seq}:${open.phase}` : `plan_next_step:${run.phase}`;
  }
  const state = await laneStateOf(db, lane);
  if ((await peekRouteOf(db, lane)) === "execution") return "execute_known_lane";
  if ((await dueBoardRecipePostingIds(db, lane, nowIso, 1)).length > 0) return "execute_board_recipe";
  if (state === "in_review") return "recovery_probe";
  if (state === "pending" || state === "canary" || state === "onboarded") return "start_run";
  return `skip:provider_${state}`;
}
