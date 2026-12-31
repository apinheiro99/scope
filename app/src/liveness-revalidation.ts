// src/liveness-revalidation.ts — periodic revalidation of verified postings (Taiga SCOPE Task #665, Epic #608).
// PO + GPT 2026-10-14: a posting that is verified, pending and not held is rechecked periodically through the SAME engine as
// onboarding and the retry worker: the evidence ladder (one injected `retrieve`, built from buildLadderDeps + the active recipe),
// the same EvidenceRecord. Timing is posting-owned; no parallel extractor lives here.
//   live + identity ok            -> reschedule (and a fresh `active` liveness event with the new EvidenceRecord)
//   proven expiry, consistent     -> the existing Expired flow: a retrieval_retries row (status expired, attempt_count = reads,
//                                    so expiredCertainty gives 60/80 and the Expired recheck lane takes over), queue_state expired
//   mismatch / identity divergence-> held for onboarding (the sendToOnboarding path), schedule dropped
//   429 / login / challenge / 403 / network -> never expiry, never verification: reschedule, 429 reschedules only that posting.
// Auto-delete is NOT part of this module.
import type { DbDriver } from "./db/driver.ts";
import type { LadderOutcome, LadderRequest } from "./retrieval-ladder.ts";
import { type RetryPolicy, nextIntervalSeconds, readRetryPolicy } from "./retrieval-retry-config.ts";
import { claimPostingLease, releaseLease, startHeartbeat } from "./execution-lease.ts";
import { getRetry, recordAttempt, registerRetry } from "./retrieval-retry-store.ts";
import { recordLivenessEvent } from "./liveness-store.ts";
import { setQueueState } from "./posting-queue-store.ts";
import { holdForOnboarding } from "./retrieval-send-to-onboarding.ts";
import { providerLaneKey } from "./retrieval-retry-worker.ts";
import { PROVEN_EXPIRED_REASONS } from "./expired-recheck.ts";
import { ensureRevalidationRows } from "./revalidation-enrollment.ts";
export { ensureRevalidationRows };

export const REVALIDATION_HOLD_REASON = "revalidation_mismatch";
/** Liveness codes written by a ladder verification: only these postings are "verified" for revalidation. */
export const VERIFIED_CODES: readonly string[] = ["retrieval_verified", "revalidation_live"];

export type RevalidationVerdict =
  | { kind: "live"; reason: string }
  | { kind: "expiry"; reason: string; httpStatus: number | null }
  | { kind: "mismatch"; reason: string }
  | { kind: "inconclusive"; reason: string; httpStatus: number | null; rateLimited: boolean; retryAfterSeconds: number | null };

/** Pure: what one ladder outcome says about a verified posting. Only provider-proven expiry counts as expiry; only an accepted page is live. */
export function decideRevalidation(o: LadderOutcome): RevalidationVerdict {
  if (o.outcome === "verified" && o.accepted) return { kind: "live", reason: o.reason };
  if (o.outcome === "mismatch") return { kind: "mismatch", reason: o.reason };
  if (o.outcome === "listing_or_expired" && PROVEN_EXPIRED_REASONS.includes(o.reason)) return { kind: "expiry", reason: o.reason, httpStatus: null };
  if (o.outcome === "unavailable" && (o.reason === "http_404" || o.reason === "http_410")) return { kind: "expiry", reason: o.reason, httpStatus: Number(o.reason.slice(5)) };
  const rateLimited = o.outcome === "rate_limited";
  return { kind: "inconclusive", reason: o.reason, httpStatus: rateLimited ? 429 : null, rateLimited, retryAfterSeconds: o.retryAfterSeconds ?? null };
}

export interface RevalidationCandidate { postingId: number; provider: string; url: string; title: string; company: string; dueAt: string; expiryReads: number }

interface Row { posting_id: number; url: string | null; title: string; company: string; checked_at: string | null; next_liveness_check: string | null; expiry_reads: number | null }

const ELIGIBLE_SQL = `
  SELECT p.id AS posting_id, ps.canonical_url AS url, p.title AS title, COALESCE(NULLIF(c.name, ''), '') AS company,
         jl.checked_at AS checked_at, rv.next_liveness_check AS next_liveness_check, rv.expiry_reads AS expiry_reads
    FROM postings p
    LEFT JOIN job_liveness jl ON jl.posting_id = p.id AND jl.result = 'active' AND jl.code IN (${VERIFIED_CODES.map((c) => `'${c}'`).join(",")})
    JOIN posting_sources ps ON ps.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = p.id)
    LEFT JOIN companies c ON c.id = p.company_id
    LEFT JOIN posting_revalidation rv ON rv.posting_id = p.id
   WHERE p.queue_state = 'pending' AND p.onboarding_hold IS NULL
     AND NOT EXISTS (SELECT 1 FROM retrieval_retries r WHERE r.posting_id = p.id)`;

/** Eligible postings (verified, pending, not held, not in another lane) whose check is due, oldest due first, at most `perLane` per lane. */
export async function listRevalidationCandidates(db: DbDriver, opts: { now: string; intervalHours: number; perLane?: number }): Promise<RevalidationCandidate[]> {
  const rows = await db.query<Row>(ELIGIBLE_SQL);
  const out: RevalidationCandidate[] = [];
  for (const r of rows) {
    if (!r.url) continue;
    // No verified liveness yet (an eligible posting without proof) is due now; otherwise one interval after the last proof.
    const dueAt = r.next_liveness_check ?? (r.checked_at ? new Date(Date.parse(r.checked_at) + opts.intervalHours * 3_600_000).toISOString() : opts.now);
    if (dueAt > opts.now) continue;
    out.push({ postingId: r.posting_id, provider: providerLaneKey(r.url), url: r.url, title: r.title, company: r.company, dueAt, expiryReads: r.expiry_reads ?? 0 });
  }
  out.sort((a, b) => (a.dueAt < b.dueAt ? -1 : a.dueAt > b.dueAt ? 1 : a.postingId - b.postingId));
  if (!opts.perLane) return out;
  const taken = new Map<string, number>();
  return out.filter((c) => {
    const n = taken.get(c.provider) ?? 0;
    if (n >= opts.perLane!) return false;
    taken.set(c.provider, n + 1);
    return true;
  });
}

export interface RevalidationDeps {
  db: DbDriver;
  now(): Date;
  retrieve(request: LadderRequest): Promise<LadderOutcome>;
  log(level: "INFO" | "WARN" | "ERROR", event: string, metadata?: Record<string, unknown>): void;
  shouldStop?(): Promise<boolean>;
  /** Task #761: a unit (its lease about to be taken) is in-flight work for the shared runtime control; the returned function ends it. Absent = no accounting. */
  beginUnit?(postingId: number): Promise<() => Promise<void>>;
}

export interface RevalidationSummary {
  startedAt: string; candidates: number; attempted: number; live: number; expiryReads: number; expired: number; mismatch: number; inconclusive: number; lanesSkipped: string[];
}

async function schedule(db: DbDriver, id: number, at: string, next: string, outcome: string, reason: string, expiryReads: number): Promise<void> {
  await db.exec(
    `INSERT INTO posting_revalidation (posting_id, next_liveness_check, last_liveness_check, check_count, expiry_reads, last_outcome, last_reason, updated_at)
     VALUES (?, ?, ?, 1, ?, ?, ?, ?)
     ON CONFLICT(posting_id) DO UPDATE SET next_liveness_check = excluded.next_liveness_check, last_liveness_check = excluded.last_liveness_check, resume = NULL,
       check_count = posting_revalidation.check_count + 1, expiry_reads = excluded.expiry_reads, last_outcome = excluded.last_outcome, last_reason = excluded.last_reason, updated_at = excluded.updated_at`,
    [id, next, at, expiryReads, outcome, reason, at],
  );
}

async function history(db: DbDriver, h: { postingId: number; at: string; outcome: string; reason: string; httpStatus: number | null; stage: string | null; nextCheckAt: string | null }): Promise<void> {
  await db.exec("INSERT INTO posting_revalidations (posting_id, checked_at, outcome, reason, http_status, stage, next_check_at) VALUES (?,?,?,?,?,?,?)",
    [h.postingId, h.at, h.outcome, h.reason, h.httpStatus, h.stage, h.nextCheckAt]);
}

/** One cycle: each lane with due postings, one item at a time, a 429 stops its lane only. */
export async function runRevalidationCycle(deps: RevalidationDeps): Promise<RevalidationSummary> {
  const policy = await readRetryPolicy(deps.db);
  const startedAt = deps.now().toISOString();
  const summary: RevalidationSummary = { startedAt, candidates: 0, attempted: 0, live: 0, expiryReads: 0, expired: 0, mismatch: 0, inconclusive: 0, lanesSkipped: [] };
  await ensureRevalidationRows(deps.db, startedAt, policy.revalidationIntervalHours);
  const cands = await listRevalidationCandidates(deps.db, { now: startedAt, intervalHours: policy.revalidationIntervalHours, perLane: policy.revalidationBatch });
  summary.candidates = cands.length;
  deps.log("INFO", "revalidation.cycle.started", { candidates: cands.length });
  const byLane = new Map<string, RevalidationCandidate[]>();
  for (const c of cands) byLane.set(c.provider, [...(byLane.get(c.provider) ?? []), c]);
  const budgetEnd = deps.now().getTime() + policy.cycleBudgetMinutes * 60_000;
  const lanes = [...byLane.keys()];
  let next = 0;
  const pool = async () => {
    while (next < lanes.length) {
      if (deps.now().getTime() >= budgetEnd) return;
      if (deps.shouldStop && (await deps.shouldStop())) return;
      const provider = lanes[next++];
      await runLane(deps, policy, provider, byLane.get(provider)!, summary);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(policy.maxParallelLanes, lanes.length)) }, pool));
  deps.log("INFO", "revalidation.cycle.finished", { ...summary });
  return summary;
}

async function runLane(deps: RevalidationDeps, policy: RetryPolicy, provider: string, items: RevalidationCandidate[], summary: RevalidationSummary): Promise<void> {
  for (const item of items) {
    if (deps.shouldStop && (await deps.shouldStop())) return;
    const endUnit = await deps.beginUnit?.(item.postingId);
    try {
      if (await revalidateOne(deps, policy, item, summary)) return;
    } catch (e) {
      deps.log("ERROR", "revalidation.item.error", { postingId: item.postingId, provider, error: (e as Error).message });
    } finally {
      await endUnit?.();
    }
  }
}

/**
 * Revalidation uses the same posting-level lease/fence as onboarding work. A mid-ladder yield persists resume + next_liveness_check
 * on this posting only; no provider/lane timing state exists.
 */
async function revalidateOne(deps: RevalidationDeps, policy: RetryPolicy, item: RevalidationCandidate, summary: RevalidationSummary): Promise<boolean> {
  const owner = `revalidation-${process.pid}`;
  const claim = await claimPostingLease(deps.db, { postingId: item.postingId, owner, now: deps.now().toISOString(), table: "posting_revalidation" });
  if (!claim.claimed) return false;
  const stopHeartbeat = startHeartbeat(deps.db, item.postingId, owner, () => deps.now().toISOString(), "posting_revalidation");
  try {
    return await revalidateOneUnleased(deps, policy, item, summary, owner);
  } finally {
    stopHeartbeat();
    await releaseLease(deps.db, item.postingId, owner, "posting_revalidation");
  }
}

/** True when the lane must stop (429). */
async function revalidateOneUnleased(deps: RevalidationDeps, policy: RetryPolicy, item: RevalidationCandidate, summary: RevalidationSummary, owner: string): Promise<boolean> {
  const { db } = deps;
  const stored = (await db.query<{ resume: string | null }>("SELECT resume FROM posting_revalidation WHERE posting_id = ?", [item.postingId]))[0]?.resume;
  const resume = stored ? (JSON.parse(stored) as LadderRequest["resume"]) : undefined;
  const outcome = await deps.retrieve({ posting: { url: item.url, title: item.title, company: item.company || null }, ...(resume ? { resume } : {}) });
  if (outcome.paced) {
    // Task #773: the ladder stopped BEFORE a stage because the host spacing had not elapsed. No request was made for it, so this is not an
    // attempt: persist the exact next stage, hold the lane until the spacing ends, release the lease (finally) and let the cycle go on.
    // ONE lease-fenced transaction: a worker that lost its lease matches no row and neither reschedules the item nor holds the lane.
    const until = new Date(outcome.paced.untilMs).toISOString();
    const nowIso = deps.now().toISOString();
    const yielded = await db.transaction(async (tx) => {
      const rows = await tx.query<{ posting_id: number }>(
        "UPDATE posting_revalidation SET resume = ?, next_liveness_check = ?, updated_at = ? WHERE posting_id = ? AND lease_owner = ? RETURNING posting_id",
        [JSON.stringify(outcome.paced!.resume), until, nowIso, item.postingId, owner],
      );
      return rows.length > 0;
    });
    if (!yielded) { deps.log("WARN", "revalidation.item.lease_lost", { postingId: item.postingId, provider: item.provider, owner, where: "paced_yield" }); return false; }
    deps.log("INFO", "revalidation.item.paced_yield", { postingId: item.postingId, provider: item.provider, nextStage: outcome.paced.resume.stage, until });
    return true;
  }
  summary.attempted++;
  const at = deps.now().toISOString();
  const after = (hours: number) => new Date(deps.now().getTime() + hours * 3_600_000).toISOString();
  const v = decideRevalidation(outcome);
  const stage = outcome.stage ?? null;

  if (v.kind === "live") {
    await recordLivenessEvent(db, { postingId: item.postingId, result: "active", code: "revalidation_live", reason: v.reason, evidence: outcome.evidence ?? null });
    const next = after(policy.revalidationIntervalHours);
    await schedule(db, item.postingId, at, next, "live", v.reason, 0);
    await history(db, { postingId: item.postingId, at, outcome: "live", reason: v.reason, httpStatus: null, stage, nextCheckAt: next });
    summary.live++;
    deps.log("INFO", "revalidation.item.live", { postingId: item.postingId, provider: item.provider, nextCheckAt: next });
    return false;
  }

  if (v.kind === "mismatch") {
    await holdForOnboarding(db, item.postingId, REVALIDATION_HOLD_REASON);
    await db.exec("DELETE FROM posting_revalidation WHERE posting_id = ?", [item.postingId]);
    await history(db, { postingId: item.postingId, at, outcome: "mismatch", reason: v.reason, httpStatus: null, stage, nextCheckAt: null });
    summary.mismatch++;
    deps.log("INFO", "revalidation.item.mismatch", { postingId: item.postingId, provider: item.provider, reason: v.reason });
    return false;
  }

  if (v.kind === "expiry") {
    const reads = item.expiryReads + 1;
    if (reads < policy.revalidationConfirmations) {
      // One proven read is a statement, not yet a verdict: the next read is spaced by the Expired recheck interval.
      const next = after(policy.expiredRecheckIntervalHours);
      await schedule(db, item.postingId, at, next, "expiry_read", v.reason, reads);
      await history(db, { postingId: item.postingId, at, outcome: "expiry_read", reason: v.reason, httpStatus: v.httpStatus, stage, nextCheckAt: next });
      summary.expiryReads++;
      deps.log("INFO", "revalidation.item.expiry_read", { postingId: item.postingId, provider: item.provider, reads, nextCheckAt: next });
      return false;
    }
    // Consistent proven expiry: enter the existing Expired flow (retry row = certainty evidence, queue_state, liveness event).
    await registerRetry(db, { postingId: item.postingId, provider: item.provider, failureClass: "listing_or_expired", reason: v.reason, httpStatus: v.httpStatus, now: at });
    await recordAttempt(db, item.postingId, { status: "expired", failureClass: "listing_or_expired", reason: v.reason, httpStatus: v.httpStatus, evidence: { ladder: outcome.evidence ?? null, source: "revalidation" }, now: at });
    await db.exec("UPDATE retrieval_retries SET attempt_count = ?, recheck_count = ? WHERE posting_id = ? AND status = 'expired'", [reads, reads, item.postingId]);
    await setQueueState(db, item.postingId, "expired");
    await recordLivenessEvent(db, { postingId: item.postingId, result: "expired", code: "revalidation_expired", reason: v.reason, evidence: outcome.evidence ?? null });
    await db.exec("DELETE FROM posting_revalidation WHERE posting_id = ?", [item.postingId]);
    await history(db, { postingId: item.postingId, at, outcome: "expired", reason: v.reason, httpStatus: v.httpStatus, stage, nextCheckAt: null });
    summary.expired++;
    deps.log("INFO", "revalidation.item.expired", { postingId: item.postingId, provider: item.provider, reads, reason: v.reason, retry: (await getRetry(db, item.postingId))?.status ?? null });
    return false;
  }

  // Inconclusive: neither expiry nor verification. A 429 reschedules only this posting.
  let next = after(policy.revalidationIntervalHours);
  if (v.rateLimited) {
    const seconds = nextIntervalSeconds(policy, 1, v.retryAfterSeconds);
    const until = new Date(deps.now().getTime() + seconds * 1000).toISOString();
    next = until;
  }
  await schedule(db, item.postingId, at, next, "inconclusive", v.reason, item.expiryReads);
  await history(db, { postingId: item.postingId, at, outcome: "inconclusive", reason: v.reason, httpStatus: v.httpStatus, stage, nextCheckAt: next });
  summary.inconclusive++;
  deps.log(v.rateLimited ? "WARN" : "INFO", "revalidation.item.inconclusive", { postingId: item.postingId, provider: item.provider, reason: v.reason, nextCheckAt: next });
  return v.rateLimited;
}
