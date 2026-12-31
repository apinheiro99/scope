// src/onboarding-recovery.ts — Taiga SCOPE Task #685 (Story #680): autonomous Discovery/Recovery. Every recoverable failure gets a
// scheduled next action; nothing waits for a human. Composes the existing generic parts (collectSamples/proposer, runCanary,
// settleCanary/strict promotion, rollback); it adds no provider-specific logic (ADR-0023).
import type { DbDriver } from "./db/driver.ts";
import { lanesDueForReprobe, parkLane, recordReprobeFailed } from "./lane-strategy-catalog.ts";
import { nextIntervalSeconds, readRetryPolicy, type RetryPolicy } from "./retrieval-retry-config.ts";
import { registerRetry } from "./retrieval-retry-store.ts";
import { providerLaneKey } from "./retrieval-retry-worker.ts";
import { collectScopedSamples } from "./recipe-proposal-flow.ts";
import { proposeRecipe } from "./recipe-proposer.ts";
import { runCanary, type CanarySample } from "./recipe-canary.ts";
import { hasBuiltInFetchCapability, hasBuiltInReadCapability, resolveStrategy } from "./onboarding-strategy.ts";
import { createDraft, getActiveRecipe, listRecipes, rollbackRecipe, settleCanary, startCanary } from "./provider-recipe-store.ts";

export const REPROBE_HOURS = 6;
export const ROLLBACK_AFTER_BAD = 3;

const hoursAgo = (nowIso: string, h: number): string => new Date(Date.parse(nowIso) - h * 3_600_000).toISOString();

/**
 * Content repair (Story #680, #686): `description_insufficient` / `company_noncanonical` are never a parking state. After its derived backoff a held posting whose last verification is older than that gets a fresh retrieval record; the retry worker
 * re-reads the page, re-runs canonicalization and re-evaluates the content: a now-sufficient posting is released by the worker
 * itself, one that is still insufficient stays held and is tried again next cycle (the hold is never cleared here).
 * Generic: no provider logic, no extra table; an open retry record is never touched.
 */
export async function repairContentHolds(db: DbDriver, nowIso: string, opts: { limit?: number; policy?: RetryPolicy } = {}): Promise<number[]> {
  const policy = opts.policy ?? (await readRetryPolicy(db));
  // Content-repair timing (its own contract, not Discovery eligibility): each prior verification that left the posting held counts as one attempt, so the wait escalates
  // along the governed retry ladder instead of a fixed 24h; a posting never verified yet is due at once.
  const all = await db.query<{ id: number; url: string; last: string | null; n: number }>(
    `SELECT p.id, ps.canonical_url AS url,
            (SELECT MAX(le.checked_at) FROM liveness_events le WHERE le.posting_id = p.id AND le.code = 'retrieval_verified') AS last,
            (SELECT COUNT(*) FROM liveness_events le WHERE le.posting_id = p.id AND le.code = 'retrieval_verified') AS n
       FROM postings p
       JOIN posting_sources ps ON ps.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = p.id)
      WHERE p.queue_state = 'pending' AND p.onboarding_hold IN ('description_insufficient', 'company_noncanonical')
        AND ps.canonical_url IS NOT NULL AND ps.canonical_url <> ''
        AND NOT EXISTS (SELECT 1 FROM retrieval_retries rr WHERE rr.posting_id = p.id)
      ORDER BY p.id`);
  const rows = all.filter((r) => !r.last || Date.parse(r.last) + nextIntervalSeconds(policy, Math.max(r.n, 1)) * 1000 <= Date.parse(nowIso)).slice(0, opts.limit ?? 200);
  const registered: number[] = [];
  for (const r of rows) {
    const res = await registerRetry(db, { postingId: r.id, provider: providerLaneKey(r.url), failureClass: "not_fetched", reason: "content_repair", now: nowIso });
    if (res.created) registered.push(r.id);
  }
  return registered;
}

/**
 * External-dependency lanes stay `blocked` only while the dependency is proven. A low-cost probe runs on a slow cadence and, when
 * green, returns the lane to Recovery (`in_review`), which the pool then retries automatically.
 */
export async function reprobeBlocked(
  db: DbDriver, nowIso: string, probe: (lane: string) => Promise<boolean>, opts: { hours?: number } = {},
): Promise<{ lane: string; recovered: boolean }[]> {
  const out: { lane: string; recovered: boolean }[] = [];
  const cutoff = hoursAgo(nowIso, opts.hours ?? REPROBE_HOURS);
  for (const r of await lanesDueForReprobe(db, cutoff)) {
    const green = await probe(r.lane).catch(() => false);
    if (green) await parkLane(db, r.lane, { reason: "reprobe_green" });
    else await recordReprobeFailed(db, r.lane, nowIso);
    out.push({ lane: r.lane, recovered: green });
  }
  return out;
}

export interface DiscoveryResult { host: string; board: string; recipeId: number | null; promoted: boolean; reason: string }

/** Deterministic held-out split by distinct posting: even positions propose, odd positions are the canary (never both). */
export function splitHeldOut<T extends { label: string }>(samples: T[]): { proposal: T[]; canary: T[] } {
  const proposal: T[] = [], canary: T[] = [];
  for (const label of ["live", "gone"]) {
    samples.filter((s) => s.label === label).forEach((s, i) => (i % 2 === 0 ? proposal : canary).push(s));
  }
  return { proposal, canary };
}

/**
 * Discovery: for each (lane, board) whose EFFECTIVE strategy is unknown (the resolver: board recipe > lane recipe > built-in), propose a DRAFT from one half of the
 * evidence and run the canary over the OTHER half (distinct real postings: held-out). Strict promotion applies; a live page
 * that shows the expiry signal is a guard violation and never promotes. A promoted recipe makes the scope resolve to Execution
 * on the next evaluation (no reinsertion).
 */
export async function discoverRecipes(db: DbDriver, nowIso: string): Promise<DiscoveryResult[]> {
  const recipes = (await listRecipes(db)).filter((r) => r.status !== "retired");
  const results: DiscoveryResult[] = [];
  for (const scope of await collectScopedSamples(db)) {
    const host = scope.provider, board = scope.board;
    if (!board) continue; // Task #893: a lane-level Strategy is never proposed as a recipe draft; it is submitted (history-owned) and proven by Discovery.
    // The REAL resolver decides: board recipe > lane recipe > built-in. A lane recipe (or a built-in) covers boards without an
    // override, so discovery runs only where the effective strategy is unknown. An in-flight draft/canary also counts (no duplicates).
    const active = (b: string) => recipes.find((r) => r.provider === host && r.board === b && r.status === "active");
    const inFlight = recipes.some((r) => r.provider === host && r.board === board && r.status !== "active");
    const effective = resolveStrategy({
      lane: host, board: board || null,
      boardRecipe: board && active(board) ? { id: active(board)!.id, version: active(board)!.version } : null,
      laneRecipe: active("") ? { id: active("")!.id, version: active("")!.version } : null,
      builtInRead: hasBuiltInReadCapability(host), builtInFetch: hasBuiltInFetchCapability(host), laneState: "in_review", route: "discovery",
    });
    if (effective.read.method !== "none" || inFlight) continue;
    const { proposal: propose, canary: heldOut } = splitHeldOut(scope.samples);
    const p = proposeRecipe(host, propose);
    if (!p.spec) { results.push({ host, board, recipeId: null, promoted: false, reason: p.reason }); continue; }
    const spec = board ? { ...p.spec, board } : p.spec;
    const draft = await createDraft(db, spec, "scope:discovery", nowIso);
    if (!draft.ok) { results.push({ host, board, recipeId: null, promoted: false, reason: draft.error }); continue; }
    const started = await startCanary(db, draft.value.id, nowIso);
    if (!started.ok) { results.push({ host, board, recipeId: draft.value.id, promoted: false, reason: started.error }); continue; }
    const canary: CanarySample[] = heldOut.map((s) => ({
      postingId: s.postingId, board: board || null, page: { text: s.text },
      expect: s.label === "gone" ? { signals: ["expired_text"] } : { noSignals: ["expired_text"] },
    }));
    const settled = await settleCanary(db, draft.value.id, runCanary(spec, canary), { recipeOnly: true }, nowIso);
    results.push({
      host, board, recipeId: draft.value.id, promoted: settled.ok && settled.value.decision.promote,
      reason: settled.ok ? settled.value.decision.reason : settled.error,
    });
  }
  return results;
}

/**
 * Strategy-linked outcomes from REAL evidence (liveness_events carrying the recipe id/version that produced the reading).
 * A recipe-attributed expiry that the same posting later contradicts with an `active` event is a false expiry (bad); an
 * attributed reading that stands is good. Returned oldest first, per recipe version.
 */
export async function collectRecipeOutcomes(db: DbDriver): Promise<{ recipeId: number; version: number; postingId: number; bad: boolean }[]> {
  const rows = await db.query<{ id: number; posting_id: number; result: string; evidence: string | null }>(
    "SELECT id, posting_id, result, evidence FROM liveness_events ORDER BY id");
  const pendingByPosting = new Map<number, { recipeId: number; version: number; at: number }>();
  const out: { at: number; recipeId: number; version: number; postingId: number; bad: boolean }[] = [];
  for (const r of rows) {
    if (r.result === "active") {
      const prior = pendingByPosting.get(r.posting_id);
      if (prior) { out.push({ at: prior.at, recipeId: prior.recipeId, version: prior.version, postingId: r.posting_id, bad: true }); pendingByPosting.delete(r.posting_id); }
    }
    let ref: { id: number; version: number } | undefined;
    if (!r.evidence) continue;
    try {
      const ev = JSON.parse(r.evidence!) as { ladder?: { recipe?: { id: number; version: number } }; recipe?: { id: number; version: number } };
      ref = ev.ladder?.recipe ?? ev.recipe;
    } catch { continue; }
    if (!ref) continue;
    if (r.result === "expired") pendingByPosting.set(r.posting_id, { recipeId: ref.id, version: ref.version, at: r.id });
    else if (r.result === "active") out.push({ at: r.id, recipeId: ref.id, version: ref.version, postingId: r.posting_id, bad: false });
  }
  // An expiry never contradicted is a standing (good) reading.
  for (const [postingId, p] of pendingByPosting) out.push({ at: p.at, recipeId: p.recipeId, version: p.version, postingId, bad: false });
  return out.sort((a, b) => a.at - b.at).map(({ at: _at, ...o }) => o);
}

/** Wired trigger (pool maintenance lane): feeds real strategy-linked evidence to the rollback decision of every active recipe. */
export async function runStrategyHealth(db: DbDriver, nowIso: string): Promise<{ provider: string; board: string; rolledBack: boolean; reason: string }[]> {
  const outcomes = await collectRecipeOutcomes(db);
  const results: { provider: string; board: string; rolledBack: boolean; reason: string }[] = [];
  for (const r of await listRecipes(db, { status: "active" })) {
    const mine = outcomes.filter((o) => o.recipeId === r.id && o.version === r.version);
    if (mine.length === 0) continue;
    const res = await rollbackIfUnhealthy(db, r.provider, r.board, mine, nowIso);
    results.push({ provider: r.provider, board: r.board, ...res });
  }
  return results;
}

/**
 * Rollback to the previous active recipe when strategy-linked evidence proves the promoted recipe unhealthy: the last
 * ROLLBACK_AFTER_BAD outcomes attributed to this exact recipe version were all guard violations / false expiries.
 */
export async function rollbackIfUnhealthy(
  db: DbDriver, provider: string, board: string, outcomes: { recipeId: number; version: number; bad: boolean }[], nowIso: string,
): Promise<{ rolledBack: boolean; reason: string }> {
  const active = await getActiveRecipe(db, provider, board);
  if (!active) return { rolledBack: false, reason: "no_active_recipe" };
  const mine = outcomes.filter((o) => o.recipeId === active.id && o.version === active.version).slice(-ROLLBACK_AFTER_BAD);
  if (mine.length < ROLLBACK_AFTER_BAD || !mine.every((o) => o.bad)) return { rolledBack: false, reason: "healthy_or_insufficient_evidence" };
  const r = await rollbackRecipe(db, provider, board, "strategy_unhealthy", nowIso);
  return r.ok ? { rolledBack: true, reason: r.value.status === "active" ? "strategy_unhealthy" : "strategy_unhealthy_retired_no_previous" } : { rolledBack: false, reason: r.error };
}
