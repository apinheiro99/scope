// src/retrieval-intake.ts — the door of the canonical retrieval flow (Taiga SCOPE Story #451, Atlas ADR-0063).
//
//   posting -> retrieval ladder -> identity guard -> outcome -> destination
//
// The ladder, the guard, the queue, the worker, the pacing and the outcome policies all exist (ADR-0059/0060/0062). This
// module only decides WHICH postings enter that one process: every posting that has not been verified is registered in the
// retrieval retry queue, where the worker takes it at the provider's pace. Registering is the whole hand-off: it retries,
// paces and backs off nothing by itself. A verified retrieval deletes the record and leaves a `retrieval_verified` liveness
// event, which is how a posting is known to have passed (there is no permanent verified state, ADR-0062 decision 3).
import type { DbDriver } from "./db/driver.ts";
import { TRACKING_LINK_HOLD, trackingOnlySql } from "./onboarding-eligibility-store.ts";
import { BACKLOG_REASON, NEW_POSTING_REASON, registerRetry } from "./retrieval-retry-store.ts";
import { providerLaneKey } from "./retrieval-retry-worker.ts";

export const NOT_FETCHED_CLASS = "not_fetched";
export const VERIFIED_LIVENESS_CODE = "retrieval_verified";

export interface IntakeResult {
  /** Postings that qualified (queued, unverified, with a link, not already in the queue). */
  eligible: number;
  registered: number;
}

/**
 * Takes tracking-only postings out of retrieval: holds them as `tracking_link` (content holds are kept) and drops the retry
 * records registered before the rule existed, so lanes stop picking them. Idempotent; returns how many records were dropped.
 */
export async function retireTrackingLinkPostings(db: DbDriver): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.query(
      `UPDATE postings SET onboarding_hold = ? WHERE ${trackingOnlySql("postings.id")}
         AND (onboarding_hold IS NULL OR onboarding_hold NOT IN ('description_insufficient','company_noncanonical')) RETURNING id`,
      [TRACKING_LINK_HOLD]);
    return (await tx.query(`DELETE FROM retrieval_retries WHERE ${trackingOnlySql("retrieval_retries.posting_id")} RETURNING id`)).length;
  });
}

/**
 * Registers every posting that is waiting in the queue lifecycle, has a link, was never verified and is not already in the
 * retrieval queue. One transaction: all of it lands or none. Idempotent: a second run finds nothing new. Resumable by
 * construction (the queue itself is the state). Existing postings enter as `backlog`; the worker serves them after due
 * retries and new postings, keeping a configured share of every batch (src/retrieval-retry-store.ts `listDue`).
 */
export async function registerUnverifiedPostings(db: DbDriver, opts: { now: string; limit?: number }): Promise<IntakeResult> {
  await retireTrackingLinkPostings(db);
  const rows = await db.query<{ posting_id: number; url: string }>(
    `SELECT p.id AS posting_id, ps.canonical_url AS url
       FROM postings p
       JOIN posting_sources ps ON ps.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = p.id)
      WHERE p.queue_state = 'pending'
        AND NOT (${trackingOnlySql("p.id")})
        AND ps.canonical_url IS NOT NULL AND ps.canonical_url <> ''
        AND NOT EXISTS (SELECT 1 FROM retrieval_retries rr WHERE rr.posting_id = p.id)
        AND NOT EXISTS (SELECT 1 FROM liveness_events le WHERE le.posting_id = p.id AND le.code = '${VERIFIED_LIVENESS_CODE}')
      ORDER BY p.id${opts.limit ? " LIMIT ?" : ""}`,
    opts.limit ? [opts.limit] : [],
  );
  let registered = 0;
  await db.transaction(async (tx) => {
    for (const r of rows) {
      const res = await registerRetry(tx, {
        postingId: r.posting_id, provider: providerLaneKey(r.url), failureClass: NOT_FETCHED_CLASS, reason: BACKLOG_REASON, now: opts.now,
      });
      if (res.created) registered++;
    }
  });
  return { eligible: rows.length, registered };
}

export interface ReconcileResult { scanned: number; unproved: number; registered: number; byQueueState: Record<string, number> }

/**
 * FULL RECONCILIATION (Story #680): every posting that is not deleted and has neither a `retrieval_verified` event nor a
 * retrieval record gets its next work item, whatever its queue_state (expired included: expiry without proof is not proof).
 * Content holds are respected (they are the posting's own audited verdict). No queue reset: existing records are never
 * touched (registerRetry is idempotent), the posting row (age, evidence) is not modified. Idempotent; dryRun only counts.
 */
export async function reconcileAllPostings(db: DbDriver, opts: { now: string; dryRun?: boolean }): Promise<ReconcileResult> {
  const scanned = (await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM postings"))[0].n;
  const rows = await db.query<{ posting_id: number; url: string; queue_state: string }>(
    `SELECT p.id AS posting_id, ps.canonical_url AS url, p.queue_state AS queue_state
       FROM postings p
       JOIN posting_sources ps ON ps.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = p.id)
      WHERE ps.canonical_url IS NOT NULL AND ps.canonical_url <> ''
        AND (p.onboarding_hold IS NULL OR p.onboarding_hold NOT IN ('description_insufficient','company_noncanonical'))
        AND NOT (${trackingOnlySql("p.id")})
        AND NOT EXISTS (SELECT 1 FROM retrieval_retries rr WHERE rr.posting_id = p.id)
        AND NOT EXISTS (SELECT 1 FROM liveness_events le WHERE le.posting_id = p.id AND le.code = '${VERIFIED_LIVENESS_CODE}')
      ORDER BY p.id`);
  const byQueueState: Record<string, number> = {};
  for (const r of rows) byQueueState[r.queue_state] = (byQueueState[r.queue_state] ?? 0) + 1;
  let registered = 0;
  if (!opts.dryRun) {
    await db.transaction(async (tx) => {
      for (const r of rows) {
        const res = await registerRetry(tx, { postingId: r.posting_id, provider: providerLaneKey(r.url), failureClass: NOT_FETCHED_CLASS, reason: BACKLOG_REASON, now: opts.now });
        if (res.created) registered++;
      }
    });
  }
  return { scanned, unproved: rows.length, registered, byQueueState };
}

/** Registers one posting created just now (Posting Enrichment calls it inside its own transaction). Idempotent. */
export async function registerNewPosting(db: DbDriver, posting: { postingId: number; url: string; now: string }): Promise<boolean> {
  const res = await registerRetry(db, {
    postingId: posting.postingId, provider: providerLaneKey(posting.url), failureClass: NOT_FETCHED_CLASS, reason: NEW_POSTING_REASON, now: posting.now,
  });
  return res.created;
}
