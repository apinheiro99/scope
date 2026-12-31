// src/provider-recipe-store.ts — Taiga SCOPE Task #662: persistence for provider recipes (migration v39).
// Specs are immutable: a change is a new version. Status moves only along src/provider-recipe.ts's lifecycle; promotion to
// active goes through decidePromotion (or an explicit human promotion) and retires the previous active in the same transaction.
import type { DbDriver } from "./db/driver.ts";
import { type StrategyProof, proofIsLive, reconcileLaneStrategy } from "./lane-strategy-catalog.ts";
import { type CanaryResult, type RecipeSpec, type RecipeStatus, canTransition, decidePromotion, validateLaneStrategy, validateRecipe } from "./provider-recipe.ts";

export interface RecipeRecord {
  id: number; provider: string; board: string; version: number; status: RecipeStatus; spec: RecipeSpec; schemaVersion: number;
  canaryResult: CanaryResult | null; createdBy: string; validatedAt: string | null; promotedBy: string | null; retiredReason: string | null;
  createdAt: string; updatedAt: string;
}

type Row = { id: number; provider: string; board: string; version: number; status: RecipeStatus; spec_json: string; schema_version: number;
  canary_result: string | null; created_by: string; validated_at: string | null; promoted_by: string | null; retired_reason: string | null; created_at: string; updated_at: string };

const toRecord = (r: Row): RecipeRecord => ({
  id: r.id, provider: r.provider, board: r.board, version: r.version, status: r.status, spec: JSON.parse(r.spec_json) as RecipeSpec, schemaVersion: r.schema_version,
  canaryResult: r.canary_result ? (JSON.parse(r.canary_result) as CanaryResult) : null, createdBy: r.created_by, validatedAt: r.validated_at,
  promotedBy: r.promoted_by, retiredReason: r.retired_reason, createdAt: r.created_at, updatedAt: r.updated_at,
});

export type StoreResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** Catalog Delete (Task #783): zero-state erases every recipe of the lane (any board, any status). Runs inside the caller's transaction, after the rows that reference them are gone. */
export async function deleteLaneRecipes(db: DbDriver, provider: string): Promise<void> {
  await db.query("DELETE FROM provider_recipes WHERE provider = ?", [provider]);
}

export async function getRecipe(db: DbDriver, id: number): Promise<RecipeRecord | null> {
  const r = (await db.query<Row>("SELECT * FROM provider_recipes WHERE id = ?", [id]))[0];
  return r ? toRecord(r) : null;
}

export async function getActiveRecipe(db: DbDriver, provider: string, board = ""): Promise<RecipeRecord | null> {
  const r = (await db.query<Row>("SELECT * FROM provider_recipes WHERE provider = ? AND board = ? AND status = 'active'", [provider, board]))[0];
  return r ? toRecord(r) : null;
}

export async function listRecipes(db: DbDriver, filter: { provider?: string; status?: RecipeStatus } = {}): Promise<RecipeRecord[]> {
  const where: string[] = []; const p: string[] = [];
  if (filter.provider) { where.push("provider = ?"); p.push(filter.provider); }
  if (filter.status) { where.push("status = ?"); p.push(filter.status); }
  const rows = await db.query<Row>(`SELECT * FROM provider_recipes ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY provider, board, version DESC`, p);
  return rows.map(toRecord);
}

/** A new immutable draft of a BOARD recipe: validated spec, next version of its (provider, board). A lane Strategy has no draft (Task #893: it is submitted and proven). */
export async function createDraft(db: DbDriver, spec: RecipeSpec, createdBy: string, now: string): Promise<StoreResult<RecipeRecord>> {
  const v = validateRecipe(spec);
  if (!v.ok) return { ok: false, error: `invalid_recipe: ${v.errors.join("; ")}` };
  if (!spec.board) return { ok: false, error: "lane_strategy_has_no_draft_lifecycle" };
  const board = spec.board;
  const next = Number((await db.query<{ n: number }>("SELECT COALESCE(MAX(version), 0) + 1 AS n FROM provider_recipes WHERE provider = ? AND board = ?", [spec.provider, board]))[0].n);
  await db.exec(
    "INSERT INTO provider_recipes (provider, board, version, status, spec_json, schema_version, created_by, created_at, updated_at) VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?)",
    [spec.provider, board, next, JSON.stringify(spec), spec.schemaVersion, createdBy, now, now]);
  const id = Number((await db.query<{ id: number }>("SELECT id FROM provider_recipes WHERE provider = ? AND board = ? AND version = ?", [spec.provider, board, next]))[0].id);
  return { ok: true, value: (await getRecipe(db, id))! };
}

async function setStatus(db: DbDriver, id: number, to: RecipeStatus, now: string, extra: { canary?: CanaryResult; promotedBy?: string; reason?: string } = {}): Promise<StoreResult<RecipeRecord>> {
  const cur = await getRecipe(db, id);
  if (!cur) return { ok: false, error: "recipe_not_found" };
  if (!canTransition(cur.status, to)) return { ok: false, error: `illegal_transition: ${cur.status} -> ${to}` };
  // Task #893: a lane-level recipe has no draft/canary lifecycle (it is created active by activateLaneStrategy and can only be retired).
  if (cur.board === "" && (to === "draft" || to === "canary")) return { ok: false, error: "lane_strategy_has_no_draft_lifecycle" };
  // Task #893: the lane-level recipe is the lane's strategy; it becomes active only through activateLaneStrategy (finalized Discovery run proof), never by a status move.
  if (to === "active" && cur.board === "") return { ok: false, error: "lane_activation_requires_discovery_proof" };
  try {
    await db.transaction(async (tx) => {
      if (to === "active") {
        await tx.exec("UPDATE provider_recipes SET status = 'retired', retired_reason = ?, updated_at = ? WHERE provider = ? AND board = ? AND status = 'active'", [`superseded_by_v${cur.version}`, now, cur.provider, cur.board]);
      }
      await tx.exec(
        `UPDATE provider_recipes SET status = ?, updated_at = ?, canary_result = COALESCE(?, canary_result),
                validated_at = CASE WHEN ? = 'active' THEN ? ELSE validated_at END, promoted_by = COALESCE(?, promoted_by), retired_reason = COALESCE(?, retired_reason) WHERE id = ?`,
        [to, now, extra.canary ? JSON.stringify(extra.canary) : null, to, now, extra.promotedBy ?? null, extra.reason ?? null, id]);
      // Task #781: the Lane Strategy Catalog owns the lane strategy; a lane-level recipe change reaches it in the same transaction.
      if (cur.board === "") await reconcileLaneStrategy(tx, cur.provider, { reason: `recipe_${to}`, now });
    });
  } catch (e) { return { ok: false, error: `transition_failed:${(e as Error).message}` }; }
  return { ok: true, value: (await getRecipe(db, id))! };
}

export const startCanary = (db: DbDriver, id: number, now: string) => setStatus(db, id, "canary", now);
export const retireRecipe = (db: DbDriver, id: number, reason: string, now: string) => setStatus(db, id, "retired", now, { reason });

/**
 * Applies the strict decision to a canary result. A promote decision activates (retiring the previous active); anything else
 * returns the candidate to draft with the result recorded. `recipeOnly` false never auto-promotes.
 */
export async function settleCanary(db: DbDriver, id: number, result: CanaryResult, change: { recipeOnly: boolean }, now: string): Promise<StoreResult<{ recipe: RecipeRecord; decision: ReturnType<typeof decidePromotion> }>> {
  const decision = decidePromotion(result, change);
  const moved = await setStatus(db, id, decision.promote ? "active" : "draft", now, { canary: result, promotedBy: decision.promote ? "auto:strict_canary" : undefined });
  return moved.ok ? { ok: true, value: { recipe: moved.value, decision } } : moved;
}

/**
 * Task #893: the lane's proven Strategy becomes its active declarative recipe in ONE step (no draft/canary/version lifecycle for the lane path):
 * the previous active lane recipe is retired and the new one inserted active, in the same transaction that reconciles the Lane Strategy Catalog.
 * Requires a live finalized Discovery proof; the catalog then promotes the lane only if the run proved exactly this fingerprint.
 */
export async function activateLaneStrategy(db: DbDriver, spec: RecipeSpec, now: string, proof: StrategyProof): Promise<StoreResult<RecipeRecord>> {
  const v = validateLaneStrategy(spec);
  if (!v.ok) return { ok: false, error: `invalid_recipe: ${v.errors.join("; ")}` };
  if (!(await proofIsLive(db, spec.provider, proof))) return { ok: false, error: "stale_discovery_proof" };
  try {
    return await db.transaction(async (tx) => {
      const next = Number((await tx.query<{ n: number }>("SELECT COALESCE(MAX(version), 0) + 1 AS n FROM provider_recipes WHERE provider = ? AND board = ''", [spec.provider]))[0].n);
      await tx.exec("UPDATE provider_recipes SET status = 'retired', retired_reason = ?, updated_at = ? WHERE provider = ? AND board = '' AND status = 'active'", [`superseded_by_v${next}`, now, spec.provider]);
      await tx.exec(
        "INSERT INTO provider_recipes (provider, board, version, status, spec_json, schema_version, created_by, validated_at, promoted_by, created_at, updated_at) VALUES (?, '', ?, 'active', ?, ?, 'strategy-submission', ?, 'auto:discovery_ladder', ?, ?)",
        [spec.provider, next, JSON.stringify(spec), spec.schemaVersion, now, now, now]);
      await reconcileLaneStrategy(tx, spec.provider, { reason: "strategy_proven", now, proof });
      const id = Number((await tx.query<{ id: number }>("SELECT id FROM provider_recipes WHERE provider = ? AND board = '' AND version = ?", [spec.provider, next]))[0].id);
      return { ok: true as const, value: (await getRecipe(tx, id))! };
    });
  } catch (e) { return { ok: false, error: `activation_failed:${(e as Error).message}` }; }
}

/** Immediate, auditable rollback: the active version is retired and the most recent retired one that was once active returns. */
export async function rollbackRecipe(db: DbDriver, provider: string, board: string, reason: string, now: string): Promise<StoreResult<RecipeRecord>> {
  const active = await getActiveRecipe(db, provider, board);
  if (!active) return { ok: false, error: "no_active_recipe" };
  const prev = (await db.query<Row>(
    "SELECT * FROM provider_recipes WHERE provider = ? AND board = ? AND status = 'retired' AND validated_at IS NOT NULL AND version < ? ORDER BY version DESC LIMIT 1",
    [provider, board, active.version]))[0];
  if (!prev) {
    // First version unhealthy: nothing to return to, but the bad recipe must not stay active. Retiring it leaves no active
    // recipe, so the resolver sends the scope back to Discovery (canary) instead of executing a known-bad strategy.
    try {
      await db.transaction(async (tx) => {
        await tx.exec("UPDATE provider_recipes SET status = 'retired', retired_reason = ?, updated_at = ? WHERE id = ?", [`rollback:${reason}:no_previous_active_version`, now, active.id]);
        if (board === "") await reconcileLaneStrategy(tx, provider, { reason: "recipe_rollback", now });
      });
    } catch (e) { return { ok: false, error: `rollback_failed:${(e as Error).message}` }; }
    return { ok: true, value: (await getRecipe(db, active.id))! };
  }
  try {
    await db.transaction(async (tx) => {
      await tx.exec("UPDATE provider_recipes SET status = 'retired', retired_reason = ?, updated_at = ? WHERE id = ?", [`rollback:${reason}`, now, active.id]);
      await tx.exec("UPDATE provider_recipes SET status = 'active', retired_reason = NULL, promoted_by = 'rollback', updated_at = ? WHERE id = ?", [now, prev.id]);
      if (board === "") await reconcileLaneStrategy(tx, provider, { reason: "recipe_rollback", now });
    });
  } catch (e) { return { ok: false, error: `rollback_failed:${(e as Error).message}` }; }
  return { ok: true, value: (await getRecipe(db, prev.id))! };
}
