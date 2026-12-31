// persistence-role: read-model — declared read contract over canonical tables; no writes outside its own derived rows, no I/O
// src/onboarding-readiness.ts — the ONE owner of Ready vs Waiting for Onboarding work (Task #776, Issue #775).
// Ready = executable now: lane eligible + posting-level due time open. Waiting = known work whose posting clock is future or lane is ineligible;
// it stays in the queue/state store, holds no worker/claim/lease, and carries the time it becomes Ready.
// The dispatcher, queues and worker read model consume this; none re-derives runnable truth.
import type { DbDriver } from "./db/driver.ts";
import { readEligibilitySnapshot } from "./onboarding-orchestrator.ts";
import { onboardingScopeOf } from "./onboarding-eligibility-store.ts";

const laneOf = (provider: string): string => onboardingScopeOf(`https://${provider}/`).provider;

export interface PendingLane { postings: number; notDue: number; runnable: number; gated: number; oldest: string | null }

/**
 * ONE snapshot of everything that decides whether a DUE retry can execute now (Task #886, Issue #884): the lanes the scheduler
 * would really start (`eligibleLanes`: deny/quarantine, blocked, Discovery eligibility and route/strategy state) and
 * posting-level due time. Every operational read model that labels, counts or orders Ready/Waiting work reads this owner.
 */
export interface ReadinessSnapshot { eligible: Set<string>; catalog: Awaited<ReturnType<typeof readEligibilitySnapshot>>["catalog"]; waits: Awaited<ReturnType<typeof readEligibilitySnapshot>>["waits"]; gates: Awaited<ReturnType<typeof readEligibilitySnapshot>>["gates"] }
export async function readReadiness(db: DbDriver, nowIso: string): Promise<ReadinessSnapshot> {
  const s = await readEligibilitySnapshot(db, nowIso);
  return { eligible: new Set(s.lanes), catalog: s.catalog, waits: s.waits, gates: s.gates };
}

/** Executable state of a DUE retry of `provider` in `lane`: runnable (Ready), gated (lane not eligible) or cooling (held). */
export type DueState = "runnable" | "gated";
export const dueStateOf = (s: ReadinessSnapshot, lane: string, _provider: string): DueState =>
  !s.eligible.has(lane) ? "gated" : "runnable";

/** Worker-claim eligibility: canonical lane readiness plus the effective posting/provider next-at. Pipeline stage/hold is not a second scheduler gate. */
export const isWorkerRunnable = (s: ReadinessSnapshot, lane: string, nextEligibleAt: string | null, nowIso: string): boolean =>
  s.eligible.has(lane) && (!nextEligibleAt || nextEligibleAt <= nowIso);

/**
 * Pending retries per lane split by posting due time and lane eligibility: not due yet, gated, or runnable.
 * The dispatcher and worker read model consume this; none re-derives it.
 */
export async function pendingByLane(db: DbDriver, nowIso: string, shared?: ReadinessSnapshot): Promise<Map<string, PendingLane>> {
  const snap = shared ?? await readReadiness(db, nowIso);
  const rows = await db.query<{ provider: string; due: number; n: number; oldest: string | null }>(
    `SELECT provider, (next_retry_at IS NULL OR next_retry_at <= ?) AS due, COUNT(*) AS n, MIN(COALESCE(next_retry_at, first_attempt_at)) AS oldest
       FROM retrieval_retries WHERE status IN ('pending','throttled') GROUP BY provider, due`, [nowIso]);
  const byLane = new Map<string, PendingLane>();
  for (const r of rows) {
    const lane = laneOf(r.provider);
    const cur = byLane.get(lane) ?? { postings: 0, notDue: 0, runnable: 0, gated: 0, oldest: null };
    cur.postings += r.n;
    if (!r.due) cur.notDue += r.n;
    else cur[dueStateOf(snap, lane, r.provider)] += r.n;
    if (r.oldest && (!cur.oldest || r.oldest < cur.oldest)) cur.oldest = r.oldest;
    byLane.set(lane, cur);
  }
  return byLane;
}
