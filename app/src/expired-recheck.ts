// src/expired-recheck.ts — background recheck of Expired rows that are not yet certain (Taiga SCOPE Task #664, Epic #608).
// PO + GPT 2026-10-14: an Expired row at certainty ~60% is NOT terminal. It is rechecked on its own lane, beside onboarding
// and the retry worker, at the lane's pace and backoff. Consistent evidence advances certainty 60 -> 80 -> 95 (the existing
// expiredCertainty policy reads the read count); a live page or a contradiction sends the posting back to onboarding, held;
// 429 / login / challenge / 403 / network failures never move certainty. Auto-delete is NOT part of this module.
// It reuses the ladder (one injected `retrieve`) and sendToOnboarding; timing is posting-owned and it fetches nothing itself.
import type { DbDriver } from "./db/driver.ts";
import type { LadderOutcome, LadderRequest } from "./retrieval-ladder.ts";
import { type RetryPolicy, nextIntervalSeconds, readRetryPolicy } from "./retrieval-retry-config.ts";
import { claimPostingLease, releaseLease, startHeartbeat } from "./execution-lease.ts";
import { expiredCertainty, isRecheckCandidate, recheckDueAt } from "./expired-certainty.ts";
import { getQueuedPosting } from "./posting-queue-store.ts";
import { sendToOnboarding } from "./retrieval-send-to-onboarding.ts";

export const PROVEN_EXPIRED_REASONS: readonly string[] = ["expired_redirect", "expired_text", "expired_text_explicit"];

export type RecheckVerdict =
  | { kind: "confirmed"; reason: string; httpStatus: number | null }
  | { kind: "contradicted"; reason: string; httpStatus: number | null }
  | { kind: "inconclusive"; reason: string; httpStatus: number | null; rateLimited: boolean; retryAfterSeconds: number | null };

/** Pure: what one ladder outcome says about an expired row. Only a provider-proven expiry confirms; only a live or contradicting page contradicts. */
export function decideRecheck(o: LadderOutcome): RecheckVerdict {
  if (o.outcome === "verified" && o.accepted) return { kind: "contradicted", reason: "live_page", httpStatus: null };
  if (o.outcome === "mismatch") return { kind: "contradicted", reason: o.reason, httpStatus: null };
  if (o.outcome === "listing_or_expired" && PROVEN_EXPIRED_REASONS.includes(o.reason)) return { kind: "confirmed", reason: o.reason, httpStatus: null };
  if (o.outcome === "unavailable" && (o.reason === "http_404" || o.reason === "http_410")) return { kind: "confirmed", reason: o.reason, httpStatus: Number(o.reason.slice(5)) };
  const rateLimited = o.outcome === "rate_limited";
  return { kind: "inconclusive", reason: o.reason, httpStatus: rateLimited ? 429 : null, rateLimited, retryAfterSeconds: o.retryAfterSeconds ?? null };
}

export interface RecheckCandidate { postingId: number; provider: string; certainty: number; dueAt: string }

interface Row {
  posting_id: number; provider: string; http_status: number | null; reason: string | null; failure_class: string; recheck_count: number;
  updated_at: string; recheck_next_at: string | null;
}

/** Expired rows still below the auto-delete certainty whose recheck time has come, oldest due first, at most `perLane` per provider. */
export async function listRecheckCandidates(db: DbDriver, opts: { now: string; intervalHours: number; perLane?: number; provider?: string }): Promise<RecheckCandidate[]> {
  const rows = await db.query<Row>(
    `SELECT posting_id, provider, http_status, reason, failure_class, recheck_count, updated_at, recheck_next_at
       FROM retrieval_retries WHERE status = 'expired'${opts.provider ? " AND provider = ?" : ""}`,
    opts.provider ? [opts.provider] : [],
  );
  const out: RecheckCandidate[] = [];
  for (const r of rows) {
    const c = expiredCertainty({ httpStatus: r.http_status, reason: r.reason, failureClass: r.failure_class, attemptCount: r.recheck_count });
    if (!isRecheckCandidate(c)) continue;
    const dueAt = recheckDueAt({ recheckNextAt: r.recheck_next_at, updatedAt: r.updated_at }, opts.intervalHours)!;
    if (dueAt <= opts.now) out.push({ postingId: r.posting_id, provider: r.provider, certainty: c.certainty, dueAt });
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

export interface RecheckDeps {
  db: DbDriver;
  now(): Date;
  retrieve(request: LadderRequest): Promise<LadderOutcome>;
  log(level: "INFO" | "WARN" | "ERROR", event: string, metadata?: Record<string, unknown>): void;
  /** Stop rule of the cycle (e.g. the rules changed under this process). */
  shouldStop?(): Promise<boolean>;
  /** Task #760: a unit (its lease taken) is in-flight work for the shared runtime control; the returned function ends it. Absent = no accounting. */
  beginUnit?(postingId: number): Promise<() => Promise<void>>;
}

export interface RecheckSummary {
  startedAt: string;
  candidates: number;
  attempted: number;
  confirmed: number;
  inconclusive: number;
  contradicted: number;
  lanesSkipped: string[];
}

async function history(db: DbDriver, h: { postingId: number; at: string; outcome: string; before: number; after: number; reason: string; httpStatus: number | null; stage: string | null; nextCheckAt: string | null }): Promise<void> {
  await db.exec(
    "INSERT INTO expired_rechecks (posting_id, checked_at, outcome, certainty_before, certainty_after, reason, http_status, stage, next_check_at) VALUES (?,?,?,?,?,?,?,?,?)",
    [h.postingId, h.at, h.outcome, h.before, h.after, h.reason, h.httpStatus, h.stage, h.nextCheckAt],
  );
}

/** One cycle: every lane with due Expired rows, one item at a time per lane, a rate limit stops its lane only. */
export async function runExpiredRecheckCycle(deps: RecheckDeps): Promise<RecheckSummary> {
  const policy = await readRetryPolicy(deps.db);
  const startedAt = deps.now().toISOString();
  const summary: RecheckSummary = { startedAt, candidates: 0, attempted: 0, confirmed: 0, inconclusive: 0, contradicted: 0, lanesSkipped: [] };
  const cands = await listRecheckCandidates(deps.db, { now: startedAt, intervalHours: policy.expiredRecheckIntervalHours, perLane: policy.expiredRecheckBatch });
  summary.candidates = cands.length;
  deps.log("INFO", "expired_recheck.cycle.started", { candidates: cands.length });
  const byLane = new Map<string, RecheckCandidate[]>();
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
  deps.log("INFO", "expired_recheck.cycle.finished", { ...summary });
  return summary;
}

async function runLane(deps: RecheckDeps, policy: RetryPolicy, provider: string, items: RecheckCandidate[], summary: RecheckSummary): Promise<void> {
  for (const item of items) {
    if (deps.shouldStop && (await deps.shouldStop())) return;
    const endUnit = await deps.beginUnit?.(item.postingId);
    try {
      if (await recheckOne(deps, policy, item, summary)) return; // rate limited: this lane stops, the others go on
    } catch (e) {
      deps.log("ERROR", "expired_recheck.item.error", { postingId: item.postingId, provider, error: (e as Error).message });
    } finally {
      await endUnit?.();
    }
  }
}

/**
 * Expired recheck uses the same posting-level lease/fence. A mid-ladder yield persists resume + recheck_next_at on this posting only.
 */
async function recheckOne(deps: RecheckDeps, policy: RetryPolicy, item: RecheckCandidate, summary: RecheckSummary): Promise<boolean> {
  const owner = `expired-recheck-${process.pid}`;
  const claim = await claimPostingLease(deps.db, { postingId: item.postingId, owner, now: deps.now().toISOString() });
  if (!claim.claimed) return false;
  const stopHeartbeat = startHeartbeat(deps.db, item.postingId, owner, () => deps.now().toISOString());
  try {
    return await recheckOneUnleased(deps, policy, item, summary, owner);
  } finally {
    stopHeartbeat();
    await releaseLease(deps.db, item.postingId, owner);
  }
}

/** True when the lane must stop (429). */
async function recheckOneUnleased(deps: RecheckDeps, policy: RetryPolicy, item: RecheckCandidate, summary: RecheckSummary, owner: string): Promise<boolean> {
  const posting = await getQueuedPosting(deps.db, item.postingId);
  const nextInterval = () => new Date(deps.now().getTime() + policy.expiredRecheckIntervalHours * 3_600_000).toISOString();
  if (!posting || !posting.url) {
    const at0 = deps.now().toISOString();
    const next = nextInterval();
    await deps.db.exec("UPDATE retrieval_retries SET recheck_last_at = ?, recheck_next_at = ?, recheck_resume = NULL WHERE posting_id = ?", [at0, next, item.postingId]);
    await history(deps.db, { postingId: item.postingId, at: at0, outcome: "inconclusive", before: item.certainty, after: item.certainty, reason: "posting_url_missing", httpStatus: null, stage: null, nextCheckAt: next });
    summary.inconclusive++;
    return false;
  }
  const stored = (await deps.db.query<{ recheck_resume: string | null }>("SELECT recheck_resume FROM retrieval_retries WHERE posting_id = ?", [item.postingId]))[0]?.recheck_resume;
  const resume = stored ? (JSON.parse(stored) as LadderRequest["resume"]) : undefined;
  const outcome = await deps.retrieve({ posting: { url: posting.url, title: posting.title, company: posting.company || null }, ...(resume ? { resume } : {}) });
  if (outcome.paced) {
    // Task #773: the ladder stopped BEFORE a stage because the host spacing had not elapsed: no request was made for it, so this is not an
    // attempt. The resume point is persisted on the row (its status and certainty evidence are untouched), the lane is held until the
    // spacing ends and the lease is released by the caller. ONE lease-fenced transaction: a worker that lost its lease changes nothing.
    const until = new Date(outcome.paced.untilMs).toISOString();
    const nowIso = deps.now().toISOString();
    const yielded = await deps.db.transaction(async (tx) => {
      const rows = await tx.query<{ posting_id: number }>(
        "UPDATE retrieval_retries SET recheck_resume = ?, recheck_next_at = ? WHERE posting_id = ? AND status = 'expired' AND lease_owner = ? RETURNING posting_id",
        [JSON.stringify(outcome.paced!.resume), until, item.postingId, owner],
      );
      return rows.length > 0;
    });
    if (!yielded) { deps.log("WARN", "expired_recheck.item.lease_lost", { postingId: item.postingId, provider: item.provider, owner, where: "paced_yield" }); return false; }
    deps.log("INFO", "expired_recheck.item.paced_yield", { postingId: item.postingId, provider: item.provider, nextStage: outcome.paced.resume.stage, until });
    return true;
  }
  summary.attempted++;
  const at = deps.now().toISOString();
  const v = decideRecheck(outcome);

  if (v.kind === "contradicted") {
    await deps.db.exec("UPDATE retrieval_retries SET recheck_resume = NULL WHERE posting_id = ?", [item.postingId]);
    await history(deps.db, { postingId: item.postingId, at, outcome: "contradicted", before: item.certainty, after: 0, reason: v.reason, httpStatus: v.httpStatus, stage: outcome.stage, nextCheckAt: null });
    await sendToOnboarding(deps.db, [item.postingId]);
    summary.contradicted++;
    deps.log("INFO", "expired_recheck.item.contradicted", { postingId: item.postingId, provider: item.provider, reason: v.reason });
    return false;
  }

  if (v.kind === "confirmed") {
    // One more consistent read. 404/410 and explicit provider text carry their own certainty (100) through http_status / reason.
    const next = nextInterval();
    await deps.db.exec(
      `UPDATE retrieval_retries SET attempt_count = attempt_count + 1, recheck_count = CASE WHEN recheck_count = 0 THEN 2 ELSE recheck_count + 1 END, reason = ?, http_status = COALESCE(?, http_status),
              failure_class = 'listing_or_expired', recheck_last_at = ?, recheck_next_at = ?, recheck_resume = NULL, last_attempt_at = ?, evidence = ?
        WHERE posting_id = ? AND status = 'expired'`,
      // The ladder evidence (rung, recipe id/version, diagnosis, excerpt) of the confirming read: the metrics per recipe read it.
      [v.reason, v.httpStatus, at, next, at, JSON.stringify({ ...((outcome.guard?.evidence as object | undefined) ?? {}), ladder: outcome.evidence ?? null }), item.postingId],
    );
    const row = (await deps.db.query<{ http_status: number | null; reason: string | null; failure_class: string; recheck_count: number }>(
      "SELECT http_status, reason, failure_class, recheck_count FROM retrieval_retries WHERE posting_id = ?", [item.postingId]))[0];
    const after = expiredCertainty({ httpStatus: row.http_status, reason: row.reason, failureClass: row.failure_class, attemptCount: row.recheck_count }).certainty;
    await history(deps.db, { postingId: item.postingId, at, outcome: "confirmed", before: item.certainty, after, reason: v.reason, httpStatus: v.httpStatus, stage: outcome.stage, nextCheckAt: next });
    summary.confirmed++;
    deps.log("INFO", "expired_recheck.item.confirmed", { postingId: item.postingId, provider: item.provider, certaintyBefore: item.certainty, certaintyAfter: after });
    return false;
  }

  // Inconclusive: certainty is untouched. A 429 reschedules only this posting.
  let nextAt = nextInterval();
  if (v.rateLimited) {
    const seconds = nextIntervalSeconds(policy, 1, v.retryAfterSeconds);
    const until = new Date(deps.now().getTime() + seconds * 1000).toISOString();
    nextAt = until;
  }
  await deps.db.exec("UPDATE retrieval_retries SET recheck_last_at = ?, recheck_next_at = ?, recheck_resume = NULL WHERE posting_id = ?", [at, nextAt, item.postingId]);
  await history(deps.db, { postingId: item.postingId, at, outcome: "inconclusive", before: item.certainty, after: item.certainty, reason: v.reason, httpStatus: v.httpStatus, stage: outcome.stage, nextCheckAt: nextAt });
  summary.inconclusive++;
  deps.log(v.rateLimited ? "WARN" : "INFO", "expired_recheck.item.inconclusive", { postingId: item.postingId, provider: item.provider, reason: v.reason, nextCheckAt: nextAt });
  return v.rateLimited;
}
