// persistence-role: read-model — declared read contract over canonical tables; no writes outside its own derived rows, no I/O
// src/onboarding-release-adapter.ts — the ONE builder of StageInput/ReleaseInput from canonical records (Story #680 / Task #683).
// Every reader that needs "is this posting released / which stage is it in" goes through here and the pure predicates of
// onboarding-strategy.ts; ELIGIBLE_SQL is the set-based SQL form of the same rule and is proven equal by the agreement test.
import type { DbDriver } from "./db/driver.ts";
import { isReleased, stageOf, type ReleaseInput, type Stage } from "./onboarding-strategy.ts";

interface Row {
  id: number; queue_state: string | null; hold: string | null; retry_status: string | null; attempts: number | null;
  next_retry_at: string | null; exhausted: number | null; verified: number; liveness: string | null; claimed: number;
}

/** Canonical inputs for the given postings (missing ids are omitted). One query per call, no per-posting reimplementation. */
export async function loadReleaseInputs(db: DbDriver, postingIds: number[]): Promise<Map<number, ReleaseInput>> {
  const out = new Map<number, ReleaseInput>();
  if (postingIds.length === 0) return out;
  const marks = postingIds.map(() => "?").join(",");
  const rows = await db.query<Row>(
    `SELECT p.id, p.queue_state, p.onboarding_hold AS hold, rr.status AS retry_status, rr.attempt_count AS attempts,
            rr.next_retry_at, CASE WHEN rr.status = 'unverifiable' THEN 1 ELSE 0 END AS exhausted,
            EXISTS (SELECT 1 FROM liveness_events le WHERE le.posting_id = p.id AND le.code IN ('retrieval_verified','revalidation_live')) AS verified,
            (SELECT jl.result FROM job_liveness jl WHERE jl.posting_id = p.id) AS liveness,
            0 AS claimed
       FROM postings p LEFT JOIN retrieval_retries rr ON rr.posting_id = p.id WHERE p.id IN (${marks})`, postingIds);
  for (const r of rows) {
    out.set(r.id, {
      deleted: false,
      hold: r.hold,
      retry: r.retry_status === null ? null : {
        status: r.retry_status as "pending" | "throttled" | "unverifiable" | "mismatch" | "expired",
        retryExhausted: r.exhausted === 1, attemptCount: r.attempts ?? 0, nextRetryAt: r.next_retry_at,
      },
      inFlight: r.claimed === 1,
      verified: r.verified === 1,
      // An identity mismatch is a retry state (V6) and keeps `retry` non-null; content holds carry the structured-content signal.
      identityOk: r.retry_status !== "mismatch",
      structuredContent: r.hold !== "description_insufficient",
      liveness: r.liveness === "expired" ? "expired" : r.liveness === "active" ? "alive" : "unknown",
    });
  }
  return out;
}

/** Released set among `postingIds`, decided by the one predicate. */
export async function releasedIds(db: DbDriver, postingIds: number[]): Promise<number[]> {
  const inputs = await loadReleaseInputs(db, postingIds);
  return [...inputs].filter(([, i]) => isReleased(i)).map(([id]) => id).sort((a, b) => a - b);
}

/** Stage per posting from the same canonical inputs. */
export async function stagesOf(db: DbDriver, postingIds: number[], nowIso: string): Promise<Map<number, Stage>> {
  const out = new Map<number, Stage>();
  for (const [id, i] of await loadReleaseInputs(db, postingIds)) out.set(id, stageOf({ ...i, now: nowIso }));
  return out;
}
