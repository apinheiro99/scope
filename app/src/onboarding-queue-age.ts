// persistence-role: read-model — declared read contract over canonical tables; no writes outside its own derived rows, no I/O
// src/onboarding-queue-age.ts — distinct queue-age metrics, each named for the persisted timestamp it is measured from
// (Taiga SCOPE Task #729, Story #720). Nothing is invented: an age whose timestamp is not persisted is null with the reason
// stated, never a guess and never the age of a different timestamp. Read-only; no canonical timestamp is ever rewritten.
import type { DbDriver } from "./db/driver.ts";

export interface QueueAges {
  postingId: number;
  asOfUtc: string;
  /** postings first appearance: MIN(posting_sources.first_seen_at). */
  firstSeenAt: string | null;
  /** retrieval_retries.created_at: when the posting entered the retry queue. */
  queuedAt: string | null;
  /** retrieval_retries.first_attempt_at / last_attempt_at. */
  firstAttemptAt: string | null;
  lastAttemptAt: string | null;
  /** COALESCE(next_retry_at, first_attempt_at) for a runnable (pending/throttled) posting that is due now. Null while not yet due or not runnable. */
  eligibleSince: string | null;
  /** Seconds, asOf - the timestamp above; null when that timestamp is null. */
  sinceFirstSeenSeconds: number | null;
  sinceQueuedSeconds: number | null;
  sinceFirstAttemptSeconds: number | null;
  sinceLastAttemptSeconds: number | null;
  waitingEligibleSeconds: number | null;
  /** Not persisted for postings: no stage-change timestamp exists, so no stage age is reported. */
  stageSince: null;
  /** Posting leases persist only an expiry, not the claim time, so no claim age is reported for them. */
  claimAgeSeconds: null;
  unavailable: { stageSince: "no persisted stage-change timestamp"; claimAgeSeconds: "posting lease has no persisted claimedAt" };
}

const age = (ts: string | null, asOf: string): number | null => {
  if (ts === null) return null;
  const s = (Date.parse(asOf) - Date.parse(ts)) / 1000;
  return Number.isFinite(s) && s >= 0 ? Math.round(s) : null;
};

export async function queueAges(db: DbDriver, postingId: number, asOfUtc: string): Promise<QueueAges | null> {
  const first = (await db.query<{ t: string | null }>("SELECT MIN(first_seen_at) AS t FROM posting_sources WHERE posting_id = ?", [postingId]))[0];
  const retry = (await db.query<{ created_at: string; first_attempt_at: string; last_attempt_at: string | null; next_retry_at: string | null; status: string }>(
    "SELECT created_at, first_attempt_at, last_attempt_at, next_retry_at, status FROM retrieval_retries WHERE posting_id = ?", [postingId]))[0];
  const firstSeenAt = first?.t ?? null;
  if (firstSeenAt === null && !retry) return null;
  // Canonical eligibility (execution-order.ts, retrieval-retry-store listDue): pending AND throttled are runnable, held back only
  // by their own next_retry_at; the eligibility time is COALESCE(next_retry_at, first_attempt_at) and a NULL next_retry_at is due.
  const runnable = retry !== undefined && (retry.status === "pending" || retry.status === "throttled");
  const eligibleAt = runnable ? (retry.next_retry_at ?? retry.first_attempt_at) : null;
  const due = eligibleAt !== null && (retry!.next_retry_at === null || Date.parse(retry!.next_retry_at) <= Date.parse(asOfUtc)) ? eligibleAt : null;
  return {
    postingId, asOfUtc, firstSeenAt, queuedAt: retry?.created_at ?? null, firstAttemptAt: retry?.first_attempt_at ?? null, lastAttemptAt: retry?.last_attempt_at ?? null, eligibleSince: due,
    sinceFirstSeenSeconds: age(firstSeenAt, asOfUtc), sinceQueuedSeconds: age(retry?.created_at ?? null, asOfUtc), sinceFirstAttemptSeconds: age(retry?.first_attempt_at ?? null, asOfUtc),
    sinceLastAttemptSeconds: age(retry?.last_attempt_at ?? null, asOfUtc), waitingEligibleSeconds: age(due, asOfUtc),
    stageSince: null, claimAgeSeconds: null, unavailable: { stageSince: "no persisted stage-change timestamp", claimAgeSeconds: "posting lease has no persisted claimedAt" },
  };
}
