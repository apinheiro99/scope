// src/lane-lifecycle.ts — Taiga SCOPE Task #783 (Story #780): the multi-owner lane operations Revalidate and Delete.
// COORDINATION ONLY: each table is written by its owner (Catalog primitives, claim pool, Discovery runs, recipe
// store), all inside ONE catalog transaction (no nested one). This module sits above those owners, so no import cycle exists.
import type { DbDriver } from "./db/driver.ts";
import { atomic, deleteCatalogLane, revalidateCatalogLane, type LaneEntry } from "./lane-strategy-catalog.ts";
import { revokeLaneClaims } from "./onboarding-claims.ts";
import { deleteLaneRuns, stopRunningLaneRuns } from "./onboarding-orchestrator.ts";
import { deleteBoardEvidence } from "./board-evidence-store.ts";
import { deleteLaneRecipes } from "./provider-recipe-store.ts";

/**
 * Revalidate: the lane stops being routable to Execution at once. Catalog state first (version invalidated, Revalidating,
 * current_run_id cleared = the stale-work fence, lane_revalidated event), then in the same transaction the claim is revoked, a running
 * Discovery checkpoint is stopped as run_revoked. Execution in flight is never killed. Blocked is refused.
 */
export async function revalidateLane(db: DbDriver, lane: string, detail: { reason?: string; now?: string } = {}): Promise<LaneEntry> {
  const now = detail.now ?? new Date().toISOString();
  const reason = detail.reason ?? "revalidate";
  return atomic(db, async () => {
    const entry = await revalidateCatalogLane(db, lane, { reason, now });
    await revokeLaneClaims(db, lane);
    await stopRunningLaneRuns(db, lane, "run_revoked", now);
    return entry;
  });
}

/**
 * Delete: zero-state for the lane. Catalog rows (history, runtime, versions cascade) go first, then claim, Discovery runs/steps,
 * board evidence and EVERY recipe of the lane. Postings, retries and sources stay; the next encounter is Discovery from zero. False for an unknown lane.
 */
export async function deleteLane(db: DbDriver, lane: string): Promise<boolean> {
  return atomic(db, async () => {
    if (!(await deleteCatalogLane(db, lane))) return false;
    await revokeLaneClaims(db, lane);
    await deleteLaneRuns(db, lane);
    await deleteBoardEvidence(db, lane);
    await deleteLaneRecipes(db, lane);
    return true;
  });
}
