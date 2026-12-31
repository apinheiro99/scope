// persistence-role: store — writes only the lane lifecycle (through its owner) and the retry rows of refused sites.
// src/site-refusal-breaker.ts — circuit breaker for sites that refuse automated reading (403, challenge page, login wall).
//
//   closed     postings are tried normally;
//   open       REFUSALS_TO_OPEN different postings were refused and none was read inside the window: the lane is Blocked, its queued
//              postings leave the queue with the reason SITE_REFUSES_ACCESS and keep the data that came with the e-mail;
//   half-open  the periodic lane re-probe (onboarding-recovery.ts) gets an answer: new postings are tried again, one refusal reopens it.
// SCOPE never works around a refusal; it stops asking.
import type { DbDriver } from "./db/driver.ts";
import { SITE_REFUSES_ACCESS, transition } from "./lane-strategy-catalog.ts";
import { hasBuiltInFetchCapability } from "./onboarding-strategy.ts";

export const REFUSALS_TO_OPEN = 5;
const WINDOW_HOURS = 24;

/** Called after a refused attempt was persisted. Returns true when this refusal opened the breaker. */
export async function recordSiteRefusal(db: DbDriver, host: string, now: string): Promise<boolean> {
  if (hasBuiltInFetchCapability(host)) return false; // a versioned adapter is trusted code: throttling, not refusal, governs it
  const since = new Date(Date.parse(now) - WINDOW_HOURS * 3_600_000).toISOString();
  const [refused] = await db.query<{ n: number }>(
    "SELECT COUNT(*) AS n FROM retrieval_retries WHERE provider = ? AND failure_class = 'blocked' AND last_attempt_at >= ?", [host, since]);
  if (Number(refused.n) < REFUSALS_TO_OPEN || (await wasReadSince(db, host, since))) return false;
  await transition(db, host, "blocked", { reason: SITE_REFUSES_ACCESS, evidence: JSON.stringify({ refusedPostings: Number(refused.n), windowHours: WINDOW_HOURS }), now });
  await settleRefusedPostings(db, now);
  return true;
}

/**
 * Takes the queued postings of every refused site out of the queue. Also run by the dispatcher, because postings of a refused site
 * keep arriving by e-mail. A posting a worker holds right now is left to that worker.
 */
export async function settleRefusedPostings(db: DbDriver, now: string): Promise<number> {
  const rows = await db.query<{ posting_id: number }>(
    `UPDATE retrieval_retries SET status = 'unverifiable', failure_class = 'blocked', reason = ?, retry_exhausted = TRUE, next_retry_at = NULL, updated_at = ?
      WHERE status IN ('pending','throttled') AND (lease_owner IS NULL OR lease_expires_at <= ?)
        AND provider IN (SELECT lane FROM lane_strategy_catalog WHERE lifecycle = 'blocked' AND reason = ?)
      RETURNING posting_id`, [SITE_REFUSES_ACCESS, now, now, SITE_REFUSES_ACCESS]);
  return rows.length;
}

async function wasReadSince(db: DbDriver, host: string, since: string): Promise<boolean> {
  const rows = await db.query(
    `SELECT 1 FROM liveness_events le JOIN posting_sources ps ON ps.posting_id = le.posting_id
      WHERE le.code = 'retrieval_verified' AND le.checked_at >= ? AND split_part(regexp_replace(LOWER(ps.canonical_url), '^https?://(www\\.)?', ''), '/', 1) = ? LIMIT 1`,
    [since, host]);
  return rows.length > 0;
}
