// persistence-role: read-model — declared read contract over canonical tables; no writes outside its own derived rows, no I/O
// src/onboarding-support-panels.ts — Taiga SCOPE Task #692 (Story #681): canonical read contracts of the supporting panels of
// the onboarding console: Strategy Catalog (Providers & Boards and Lane Throttling were removed in Task #786). One resolver-backed helper (scopeStrategy) feeds
// every panel, so lane/group/Strategy labels cannot disagree across panels. Strategy keeps fetch and read orthogonal (source +
// version each); a Recipe is only the persisted subtype of READ (provider_recipes). No UI vocabulary is derived by a client.
import type { DbDriver } from "./db/driver.ts";
import { onboardingScopeOf } from "./onboarding-eligibility-store.ts";
import { getBoardEvidence, listBoardEvidence } from "./board-evidence-store.ts";
import { laneStateOf, listLanes, peekRouteOf } from "./lane-strategy-catalog.ts";
import type { LaneState } from "./onboarding-strategy.ts";
import { getActiveRecipe, listRecipes } from "./provider-recipe-store.ts";
import { recipeMetrics } from "./recipe-metrics.ts";
import { laneStrategy } from "./onboarding-lane-read.ts";
import { hasBuiltInFetchCapability, hasBuiltInReadCapability, providerFamilyOf, resolveStrategy, type Group, type Strategy } from "./onboarding-strategy.ts";

/** A recipe needs at least this many classified reads before its health is shown; below it the answer is n/a. */
export const MIN_HEALTH_SAMPLE = 10;

export interface StrategyView {
  /** Short product label (e.g. "API · Built-in", "HTTP · Recipe v3", "Unknown"); fetch and read stay separate below. */
  label: string;
  fetch: Strategy["fetch"] & { version: number | null };
  read: Strategy["read"];
  /** Recipe is a persisted subtype of read only; null when the read strategy is not a recipe. */
  recipe: { id: number; version: number; hit: "board" | "lane" } | null;
}
export type Health = { state: "n/a"; sample: number; minSample: number } | { state: "ok" | "degraded"; understoodRate: number; sample: number; minSample: number };

const labelOf = (s: Strategy): string => {
  const f = s.fetch.method === "provider-api" ? "API" : "HTTP";
  return s.read.method === "recipe" ? `${f} · Recipe v${s.read.version}` : s.read.method === "builtin" ? `${f} · Built-in` : "Unknown";
};
const viewOf = (s: Strategy): StrategyView => ({
  label: labelOf(s), fetch: { ...s.fetch, version: null }, read: s.read,
  recipe: s.read.method === "recipe" && s.read.recipeId !== null && s.read.hit ? { id: s.read.recipeId, version: s.read.version!, hit: s.read.hit } : null,
});

/** The one resolver-backed strategy of a lane/board scope, shared by every panel. */
export async function scopeStrategy(db: DbDriver, lane: string, board: string | null, nowIso: string): Promise<Strategy> {
  if (!board) return laneStrategy(db, lane, nowIso, true);
  const state = (await getBoardEvidence(db, lane, board))?.state ?? (await laneStateOf(db, lane));
  const laneRec = await getActiveRecipe(db, lane, "");
  const boardRec = await getActiveRecipe(db, lane, board);
  return resolveStrategy({
    lane, board, builtInRead: hasBuiltInReadCapability(lane), builtInFetch: hasBuiltInFetchCapability(lane), laneState: state, route: await peekRouteOf(db, lane), // a board never routes: the lane's Catalog route decides
    laneRecipe: laneRec ? { id: laneRec.id, version: laneRec.version } : null,
    boardRecipe: boardRec ? { id: boardRec.id, version: boardRec.version } : null,
  });
}

async function healthByRecipe(db: DbDriver): Promise<Map<number, Health>> {
  const out = new Map<number, Health>();
  for (const m of await recipeMetrics(db)) {
    const cur = out.get(m.recipeId) as { sample: number; understoodRate: number } | undefined;
    // metrics are per (recipe, version): the health of the recipe id is its most-sampled version
    if (cur && cur.sample >= m.total) continue;
    out.set(m.recipeId, m.total < MIN_HEALTH_SAMPLE
      ? { state: "n/a", sample: m.total, minSample: MIN_HEALTH_SAMPLE }
      : { state: m.understoodRate >= 0.8 ? "ok" : "degraded", understoodRate: m.understoodRate, sample: m.total, minSample: MIN_HEALTH_SAMPLE });
  }
  return out;
}
const healthOf = (s: Strategy, byRecipe: Map<number, Health>): Health =>
  (s.read.recipeId !== null ? byRecipe.get(s.read.recipeId) : undefined) ?? { state: "n/a", sample: 0, minSample: MIN_HEALTH_SAMPLE };

interface ScopeKey { lane: string; board: string | null }
const keyOf = (k: ScopeKey): string => `${k.lane}\u0000${k.board ?? ""}`;

async function knownScopes(db: DbDriver): Promise<Map<string, ScopeKey>> {
  const out = new Map<string, ScopeKey>();
  const add = (lane: string, board: string | null) => out.set(keyOf({ lane, board }), { lane, board });
  for (const r of await listLanes(db)) add(r.lane, null);
  for (const r of await listBoardEvidence(db)) add(r.provider, r.board);
  for (const r of await db.query<{ provider: string; board: string }>("SELECT DISTINCT provider, board FROM provider_recipes WHERE status = 'active'")) add(r.provider, r.board || null);
  for (const r of await db.query<{ url: string | null }>(
    `SELECT DISTINCT ps.canonical_url AS url FROM retrieval_retries rr JOIN posting_sources ps ON ps.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = rr.posting_id)`)) {
    if (!r.url) continue;
    const s = onboardingScopeOf(r.url);
    add(s.provider, null);
    if (s.board) add(s.provider, s.board);
  }
  return out;
}

// --- Strategy Catalog ------------------------------------------------------------------------------------------------------

export interface CatalogRow {
  lane: string; board: string | null; family: string | null;
  strategy: StrategyView; laneState: LaneState; group: Group; health: Health;
  /** Non-active BOARD recipe versions of the scope (draft/canary/retired): lifecycle detail, never the effective Strategy. */
  lifecycle: { id: number; version: number; status: string; retiredReason: string | null }[];
}
export interface CatalogPage { rows: CatalogRow[]; total: number; asOf: string }

export async function readStrategyCatalog(db: DbDriver, nowIso: string): Promise<CatalogPage> {
  const scopes = await knownScopes(db);
  const health = await healthByRecipe(db);
  const lifecycle = new Map<string, CatalogRow["lifecycle"]>();
  for (const r of await listRecipes(db)) {
    if (r.status === "active") continue;
    const k = keyOf({ lane: r.provider, board: r.board || null });
    scopes.set(k, { lane: r.provider, board: r.board || null });
    lifecycle.set(k, [...(lifecycle.get(k) ?? []), { id: r.id, version: r.version, status: r.status, retiredReason: r.retiredReason }]);
  }
  const rows: CatalogRow[] = [];
  for (const sc of scopes.values()) {
    const s = await scopeStrategy(db, sc.lane, sc.board, nowIso);
    rows.push({ lane: sc.lane, board: sc.board, family: providerFamilyOf(sc.lane), strategy: viewOf(s), laneState: s.laneState, group: s.group, health: healthOf(s, health), lifecycle: lifecycle.get(keyOf(sc)) ?? [] });
  }
  rows.sort((a, b) => a.lane.localeCompare(b.lane) || (a.board ?? "").localeCompare(b.board ?? ""));
  return { rows, total: rows.length, asOf: nowIso };
}
