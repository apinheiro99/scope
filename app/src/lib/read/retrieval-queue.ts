// lib/read/retrieval-queue.ts — read model of the retrieval retry queue for the Pipeline operational views.
// Taiga SCOPE Story #495 / Task #500, ADR-0062. Read-only. The counters and the rows come from the same SQL, so the tabs of
// the Pipeline can never disagree with the list under them (the UI guesses nothing).
import { expiredCertainty, isRecheckCandidate, recheckDueAt } from "../../expired-certainty.ts";

/** The four operational views. There is no `verified` view: a verified retrieval leaves the queue. */
export const RETRIEVAL_VIEWS = ["rate_limited", "unverifiable", "mismatch", "expired"] as const;
export type RetrievalView = (typeof RETRIEVAL_VIEWS)[number];

// View membership, in one place. `rate_limited` is ONLY work under an active rate limit (status `throttled`, ADR-0082): an ordinary pending
// retry, even one carrying historical 429 evidence, is plain queued work and is not listed here. `unverifiable` is only what the
// system stopped on: a final verdict or retries exhausted.
// A posting held by onboarding (Epic #608, PO 2026-10-14) belongs to the onboarding views, not to this legacy queue:
// its retry rows stay untouched (no deletion), they are only not listed here, so the tabs read zero for held postings.
const NOT_ONBOARDING_HELD = "NOT EXISTS (SELECT 1 FROM postings hp WHERE hp.id = r.posting_id AND hp.onboarding_hold IS NOT NULL)";
const VIEW_WHERE: Record<RetrievalView, string> = {
  rate_limited: `r.status = 'throttled' AND ${NOT_ONBOARDING_HELD}`,
  unverifiable: `r.status = 'unverifiable' AND ${NOT_ONBOARDING_HELD}`,
  mismatch: `r.status = 'mismatch' AND ${NOT_ONBOARDING_HELD}`,
  expired: `r.status = 'expired' AND ${NOT_ONBOARDING_HELD}`,
};

export type RetrievalQueueItem = {
  postingId: number;
  company: string;
  title: string;
  url: string | null;
  /** The retry lane (host) the worker uses. */
  provider: string;
  status: "pending" | "unverifiable" | "mismatch" | "expired";
  failureClass: string;
  reason: string | null;
  httpStatus: number | null;
  attemptCount: number;
  retryCycle: number;
  /** Badge inside the UNVERIFIABLE view: every automatic retry was used. */
  retryExhausted: boolean;
  firstAttemptAt: string;
  lastAttemptAt: string | null;
  nextRetryAt: string | null;
  /** Expired view only: 0-100 certainty that the posting is really expired, and what it rests on (src/expired-certainty.ts). */
  certainty: number | null;
  certaintyBasis: string | null;
  /** Expired view only (Task #664): the next background recheck of a row below the auto-delete certainty; null when none is scheduled. */
  recheckNextAt: string | null;
  /** Expired view only: when the last recheck ran, and how many rechecks are in the history. */
  recheckLastAt: string | null;
  recheckCount: number;
  /** Ladder evidence of the last verdict (src/retrieval-evidence.ts): which rung and signal produced it, or null for older rows. */
  evidence: { rung: string; stage: string; signal: string; expiryEvidence: boolean; needsVision: boolean } | null;
  /** Postings.queue_state, so a kept expired posting is visibly `expired`. */
  postingState: string;
  /** False when something protected references the posting (an application or an identity conflict): Delete is refused. */
  deletable: boolean;
};

export type RetrievalQueuePage = { view: RetrievalView; items: RetrievalQueueItem[]; total: number; limit: number; offset: number };

export type RetrievalQueueSummary = {
  counters: Record<RetrievalView, number> & { retryExhausted: number };
  /** Pending records whose time has come (waiting for the worker). */
  due: number;
  nextRetryAt: string | null;
  /** Expired rows below the auto-delete certainty that the background recheck lane still works on (Task #664). */
  expiredRecheck: { candidates: number; due: number; nextRecheckAt: string | null; intervalHours: number | null };
  /** Verified, pending, not-held postings the periodic revalidation lane works on (Task #665). */
  revalidation: { eligible: number; due: number; nextCheckAt: string | null; intervalHours: number | null };
};

export const DEFAULT_QUEUE_LIMIT = 100;
export const MAX_QUEUE_LIMIT = 500;

type Row = {
  posting_id: number; company: string; title: string; url: string | null; lane: string; status: RetrievalQueueItem["status"];
  failure_class: string; reason: string | null; http_status: number | null; attempt_count: number; recheck_count: number; retry_cycle: number;
  retry_exhausted: number; first_attempt_at: string; last_attempt_at: string | null; next_retry_at: string | null;
  queue_state: string; protected_n: number; evidence: string | null;
  updated_at: string; recheck_next_at: string | null; recheck_last_at: string | null; recheck_n: number;
};

const SELECT = `
  SELECT r.posting_id, COALESCE(NULLIF(c.name, ''), '') AS company, p.title AS title, ps.canonical_url AS url, r.provider AS lane,
         r.status, r.failure_class, r.reason, r.http_status, r.attempt_count, r.recheck_count, r.retry_cycle, r.retry_exhausted,
         r.first_attempt_at, r.last_attempt_at, r.next_retry_at, p.queue_state, r.evidence, r.updated_at, r.recheck_next_at, r.recheck_last_at,
         (SELECT COUNT(*) FROM expired_rechecks h WHERE h.posting_id = r.posting_id) AS recheck_n,
         (SELECT COUNT(*) FROM applications a WHERE a.posting_id = r.posting_id)
         + (SELECT COUNT(*) FROM posting_identity_conflicts k WHERE k.posting_low = r.posting_id OR k.posting_high = r.posting_id) AS protected_n
    FROM retrieval_retries r
    JOIN postings p ON p.id = r.posting_id
    LEFT JOIN companies c ON c.id = p.company_id
    LEFT JOIN posting_sources ps ON ps.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = p.id)`;

const ladderEvidence = (raw: string | null): RetrievalQueueItem["evidence"] => {
  if (raw == null) return null;
  try {
    const l = (JSON.parse(raw) as { ladder?: Record<string, unknown> | null } | null)?.ladder;
    if (!l || typeof l.rung !== "string") return null;
    return { rung: l.rung, stage: String(l.stage ?? ""), signal: String(l.signal ?? ""), expiryEvidence: l.expiryEvidence === true, needsVision: l.needsVision === true };
  } catch { return null; }
};

const toItem = (r: Row, recheckIntervalHours: number | null): RetrievalQueueItem => {
  const c = r.status === "expired" ? expiredCertainty({ httpStatus: r.http_status, reason: r.reason, failureClass: r.failure_class, attemptCount: r.recheck_count }) : null;
  return {
  postingId: r.posting_id, company: r.company, title: r.title, url: r.url, provider: r.lane, status: r.status, failureClass: r.failure_class,
  reason: r.reason, httpStatus: r.http_status, attemptCount: r.attempt_count, retryCycle: r.retry_cycle, retryExhausted: r.retry_exhausted === 1,
  firstAttemptAt: r.first_attempt_at, lastAttemptAt: r.last_attempt_at, nextRetryAt: r.next_retry_at, postingState: r.queue_state, deletable: r.protected_n === 0,
  certainty: c?.certainty ?? null, certaintyBasis: c?.basis ?? null, evidence: ladderEvidence(r.evidence),
  recheckNextAt: c && isRecheckCandidate(c) ? recheckDueAt({ recheckNextAt: r.recheck_next_at, updatedAt: r.updated_at }, recheckIntervalHours) : null,
  recheckLastAt: r.status === "expired" ? r.recheck_last_at : null, recheckCount: r.status === "expired" ? r.recheck_n : 0,
};};

export function isRetrievalView(v: string): v is RetrievalView {
  return (RETRIEVAL_VIEWS as readonly string[]).includes(v);
}

export type ExpiredRecheckEntry = {
  checkedAt: string; outcome: "confirmed" | "inconclusive" | "contradicted"; certaintyBefore: number; certaintyAfter: number;
  reason: string | null; httpStatus: number | null; stage: string | null; nextCheckAt: string | null;
};

export type PostingRevalidationEntry = {
  checkedAt: string; outcome: "live" | "expiry_read" | "expired" | "mismatch" | "inconclusive"; reason: string | null;
  httpStatus: number | null; stage: string | null; nextCheckAt: string | null;
};

import type { DbDriver } from "../../db/driver.ts";

async function recheckIntervalHoursAsync(db: DbDriver): Promise<number | null> {
  const r = (await db.query<{ value: string }>("SELECT value FROM runtime_settings WHERE key = 'retrieval_retry_expired_recheck_interval_hours'"))[0];
  const n = r ? Number(r.value) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

export async function listRetrievalQueueAsync(db: DbDriver, view: RetrievalView, opts: { limit?: number; offset?: number } = {}): Promise<RetrievalQueuePage> {
  const limit = Math.min(Math.max(opts.limit ?? DEFAULT_QUEUE_LIMIT, 1), MAX_QUEUE_LIMIT);
  const offset = Math.max(opts.offset ?? 0, 0);
  const filter = VIEW_WHERE[view];
  const total = Number((await db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM retrieval_retries r WHERE ${filter}`))[0]?.n ?? 0);
  const order = view === "rate_limited" ? "r.next_retry_at, r.posting_id" : "r.updated_at DESC, r.posting_id";
  const rows = await db.query<Row>(`${SELECT} WHERE ${filter} ORDER BY ${order} LIMIT ? OFFSET ?`, [limit, offset]);
  const hours = await recheckIntervalHoursAsync(db);
  return { view, items: rows.map((r) => toItem(r, hours)), total, limit, offset };
}

async function revalidationSummaryAsync(db: DbDriver, nowIso: string): Promise<RetrievalQueueSummary["revalidation"]> {
  const setting = (await db.query<{ value: string }>("SELECT value FROM runtime_settings WHERE key = 'retrieval_retry_revalidation_interval_hours'"))[0];
  const h = setting ? Number(setting.value) : NaN;
  const intervalHours = Number.isFinite(h) && h > 0 ? h : null;
  const rows = await db.query<{ checked_at: string; next_check: string | null }>(
    `SELECT jl.checked_at AS checked_at, rv.next_liveness_check AS next_check
       FROM postings p
       JOIN job_liveness jl ON jl.posting_id = p.id AND jl.result = 'active' AND jl.code IN ('retrieval_verified','revalidation_live')
       LEFT JOIN posting_revalidation rv ON rv.posting_id = p.id
      WHERE p.queue_state = 'pending' AND p.onboarding_hold IS NULL
        AND NOT EXISTS (SELECT 1 FROM retrieval_retries r WHERE r.posting_id = p.id)`,
  );
  const out = { eligible: rows.length, due: 0, nextCheckAt: null as string | null, intervalHours };
  for (const row of rows) {
    const at = row.next_check ?? (intervalHours === null ? null : new Date(Date.parse(row.checked_at) + intervalHours * 3_600_000).toISOString());
    if (at === null) continue;
    if (at <= nowIso) out.due++;
    if (out.nextCheckAt === null || at < out.nextCheckAt) out.nextCheckAt = at;
  }
  return out;
}

export async function getRetrievalQueueSummaryAsync(db: DbDriver, now: Date = new Date()): Promise<RetrievalQueueSummary> {
  const n = async (sql: string, params: (string | number)[] = []) => Number((await db.query<{ n: number }>(sql, params))[0]?.n ?? 0);
  const nowIso = now.toISOString();
  const [rateLimited, unverifiable, mismatch, expiredN, retryExhausted, due, nextRows, hours, expired, revalidation] = await Promise.all([
    n(`SELECT COUNT(*) AS n FROM retrieval_retries r WHERE ${VIEW_WHERE.rate_limited}`),
    n(`SELECT COUNT(*) AS n FROM retrieval_retries r WHERE ${VIEW_WHERE.unverifiable}`),
    n(`SELECT COUNT(*) AS n FROM retrieval_retries r WHERE ${VIEW_WHERE.mismatch}`),
    n(`SELECT COUNT(*) AS n FROM retrieval_retries r WHERE ${VIEW_WHERE.expired}`),
    n(`SELECT COUNT(*) AS n FROM retrieval_retries r WHERE r.retry_exhausted = TRUE AND ${NOT_ONBOARDING_HELD}`),
    n(`SELECT COUNT(*) AS n FROM retrieval_retries r WHERE r.status IN ('pending','throttled') AND r.next_retry_at <= ? AND ${NOT_ONBOARDING_HELD}`, [nowIso]),
    db.query<{ v: string | null }>(`SELECT MIN(r.next_retry_at) AS v FROM retrieval_retries r WHERE r.status IN ('pending','throttled') AND ${NOT_ONBOARDING_HELD}`),
    recheckIntervalHoursAsync(db),
    db.query<{ http_status: number | null; reason: string | null; failure_class: string; recheck_count: number; updated_at: string; recheck_next_at: string | null }>("SELECT http_status, reason, failure_class, recheck_count, updated_at, recheck_next_at FROM retrieval_retries WHERE status = 'expired'"),
    revalidationSummaryAsync(db, nowIso),
  ]);
  const recheck = { candidates: 0, due: 0, nextRecheckAt: null as string | null, intervalHours: hours };
  for (const e of expired) {
    if (!isRecheckCandidate(expiredCertainty({ httpStatus: e.http_status, reason: e.reason, failureClass: e.failure_class, attemptCount: e.recheck_count }))) continue;
    recheck.candidates++;
    const at = recheckDueAt({ recheckNextAt: e.recheck_next_at, updatedAt: e.updated_at }, hours);
    if (at === null) continue;
    if (at <= nowIso) recheck.due++;
    if (recheck.nextRecheckAt === null || at < recheck.nextRecheckAt) recheck.nextRecheckAt = at;
  }
  return {
    counters: { rate_limited: rateLimited, unverifiable, mismatch, expired: expiredN, retryExhausted }, due,
    nextRetryAt: nextRows[0]?.v ?? null,
    expiredRecheck: recheck, revalidation,
  };
}

export async function listExpiredRechecksAsync(db: DbDriver, postingId: number, limit = 50): Promise<ExpiredRecheckEntry[]> {
  const rows = await db.query<{ checked_at: string; outcome: ExpiredRecheckEntry["outcome"]; certainty_before: number; certainty_after: number; reason: string | null; http_status: number | null; stage: string | null; next_check_at: string | null }>(
    "SELECT checked_at, outcome, certainty_before, certainty_after, reason, http_status, stage, next_check_at FROM expired_rechecks WHERE posting_id = ? ORDER BY checked_at DESC, id DESC LIMIT ?", [postingId, Math.min(Math.max(limit, 1), 200)]);
  return rows.map((x) => ({ checkedAt: x.checked_at, outcome: x.outcome, certaintyBefore: x.certainty_before, certaintyAfter: x.certainty_after, reason: x.reason, httpStatus: x.http_status, stage: x.stage, nextCheckAt: x.next_check_at }));
}

export async function getPostingRevalidationAsync(db: DbDriver, postingId: number, limit = 50) {
  const [schedRows, rows] = await Promise.all([
    db.query<{ next_liveness_check: string; last_liveness_check: string | null; check_count: number; expiry_reads: number; last_outcome: string | null; last_reason: string | null }>("SELECT next_liveness_check, last_liveness_check, check_count, expiry_reads, last_outcome, last_reason FROM posting_revalidation WHERE posting_id = ?", [postingId]),
    db.query<{ checked_at: string; outcome: PostingRevalidationEntry["outcome"]; reason: string | null; http_status: number | null; stage: string | null; next_check_at: string | null }>("SELECT checked_at, outcome, reason, http_status, stage, next_check_at FROM posting_revalidations WHERE posting_id = ? ORDER BY checked_at DESC, id DESC LIMIT ?", [postingId, Math.min(Math.max(limit, 1), 200)]),
  ]);
  const sched = schedRows[0];
  return { nextLivenessCheck: sched?.next_liveness_check ?? null, lastLivenessCheck: sched?.last_liveness_check ?? null, checkCount: sched?.check_count ?? 0,
    expiryReads: sched?.expiry_reads ?? 0, lastOutcome: sched?.last_outcome ?? null, lastReason: sched?.last_reason ?? null,
    history: rows.map((x): PostingRevalidationEntry => ({ checkedAt: x.checked_at, outcome: x.outcome, reason: x.reason, httpStatus: x.http_status, stage: x.stage, nextCheckAt: x.next_check_at })) };
}
