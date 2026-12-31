// src/retrieval-retry-store.ts — the persistent retrieval retry queue (Taiga SCOPE Story #495 / Task #496, ADR-0062).
//
// One record per posting whose retrieval is not resolved (retrieval_retries.posting_id is UNIQUE); a verified retrieval
// deletes it, so there is no `verified` state. The record holds retrieval-attempt state only: the posting's lifecycle stays
// in postings.queue_state and job_liveness (posting-queue-store.ts, liveness-store.ts). `retry_exhausted` is a flag on an
// `unverifiable` record, never a state. Retry timing is posting-owned in `next_retry_at`; provider capacity for Delayed Retry
// is maintained separately. All SQL for this queue is here; callers pass the clock.
import type { DbDriver } from "./db/driver.ts";
import { trackingOnlySql } from "./onboarding-eligibility-store.ts";
import { EXECUTION_ORDER_SQL } from "./execution-order.ts";

// `throttled` (v34, Task #653): schema contract only. Nothing writes it and the worker selects only `pending` until Story #613.
export const RETRY_STATUSES = ["pending", "throttled", "unverifiable", "mismatch", "expired"] as const;
export type RetryStatus = (typeof RETRY_STATUSES)[number];

export interface RetryRecord {
  id: number;
  postingId: number;
  provider: string;
  status: RetryStatus;
  /** The guard outcome that produced the record (rate_limited | blocked | unavailable | unverifiable | mismatch | listing_or_expired). */
  failureClass: string;
  reason: string | null;
  httpStatus: number | null;
  retryAfterSeconds: number | null;
  attemptCount: number;
  retryCycle: number;
  retryExhausted: boolean;
  firstAttemptAt: string;
  lastAttemptAt: string | null;
  nextRetryAt: string | null;
  /** Live method/stage the posting is being retrieved with right now (provider | http | firefox | webkit | future); null at rest. */
  currentMethod: string | null;
  currentMethodAt: string | null;
  evidence: unknown;
  createdAt: string;
  updatedAt: string;
}

interface RetryRow {
  id: number; posting_id: number; provider: string; status: RetryStatus; failure_class: string; reason: string | null;
  http_status: number | null; retry_after_seconds: number | null; attempt_count: number; retry_cycle: number; retry_exhausted: number;
  first_attempt_at: string; last_attempt_at: string | null; next_retry_at: string | null; evidence: string | null;
  current_method: string | null; current_method_at: string | null;
  created_at: string; updated_at: string;
}

const toRecord = (r: RetryRow): RetryRecord => ({
  id: r.id, postingId: r.posting_id, provider: r.provider, status: r.status, failureClass: r.failure_class, reason: r.reason,
  httpStatus: r.http_status, retryAfterSeconds: r.retry_after_seconds, attemptCount: r.attempt_count, retryCycle: r.retry_cycle,
  retryExhausted: r.retry_exhausted === 1, firstAttemptAt: r.first_attempt_at, lastAttemptAt: r.last_attempt_at,
  nextRetryAt: r.next_retry_at, currentMethod: r.current_method ?? null, currentMethodAt: r.current_method_at ?? null, evidence: r.evidence == null ? null : JSON.parse(r.evidence), createdAt: r.created_at, updatedAt: r.updated_at,
});

export interface RegisterRetryInput {
  postingId: number;
  provider: string;
  failureClass: string;
  reason?: string | null;
  httpStatus?: number | null;
  /** When the first attempt becomes due; defaults to `now` (a newly registered item is due at once). */
  nextRetryAt?: string;
  now: string;
}

/**
 * Registers a posting as temporarily unresolved. Idempotent per posting: an existing record is left untouched, so a second
 * producer (or a rerun) can never reset attempts, cycle or schedule. Returns whether a record was created.
 * A posting with only tracking links is never registered: this is the one door into retrieval and onboarding.
 */
export async function registerRetry(db: DbDriver, input: RegisterRetryInput): Promise<{ created: boolean }> {
  const tracking = await db.query(`SELECT 1 FROM postings p WHERE p.id = ? AND ${trackingOnlySql("p.id")}`, [input.postingId]);
  if (tracking.length > 0) return { created: false };
  const rows = await db.query<{ id: number }>(
    `INSERT INTO retrieval_retries
       (posting_id, provider, status, failure_class, reason, http_status, attempt_count, first_attempt_at, next_retry_at, created_at, updated_at)
     VALUES (?, ?, 'pending', ?, ?, ?, 0, ?, ?, ?, ?)
     ON CONFLICT(posting_id) DO NOTHING
     RETURNING id`,
    [input.postingId, input.provider, input.failureClass, input.reason ?? null, input.httpStatus ?? null, input.now, input.nextRetryAt ?? input.now, input.now, input.now],
  );
  return { created: rows.length > 0 };
}

export interface RecordAttemptInput {
  status: RetryStatus;
  failureClass: string;
  reason?: string | null;
  httpStatus?: number | null;
  retryAfterSeconds?: number | null;
  /** Required when `status` is pending, forbidden otherwise (the table enforces it). */
  nextRetryAt?: string | null;
  retryExhausted?: boolean;
  evidence?: unknown;
  now: string;
  /** Task #704: when set, the write is fenced (CAS) by this lease owner; a stale worker's settle matches no row. */
  leaseOwner?: string;
}

/** Records one finished attempt: attempt_count + 1, last_attempt_at, and the new status/schedule. False when no record exists. */
export async function recordAttempt(db: DbDriver, postingId: number, input: RecordAttemptInput): Promise<boolean> {
  const fenced = input.leaseOwner !== undefined;
  const rows = await db.query<{ id: number }>(
    `UPDATE retrieval_retries
        SET status = ?, failure_class = ?, reason = ?, http_status = ?, retry_after_seconds = ?, next_retry_at = ?,
            retry_exhausted = ?, evidence = ?, attempt_count = attempt_count + 1, last_attempt_at = ?, updated_at = ?,
            lease_owner = NULL, lease_expires_at = NULL, current_method = NULL, current_method_at = NULL
      WHERE posting_id = ?${fenced ? " AND lease_owner = ?" : ""} RETURNING id`,
    [
      input.status, input.failureClass, input.reason ?? null, input.httpStatus ?? null, input.retryAfterSeconds ?? null,
      input.status === "pending" || input.status === "throttled" ? (input.nextRetryAt ?? null) : null,
      Boolean(input.retryExhausted),
      input.evidence === undefined ? null : JSON.stringify(input.evidence), input.now, input.now, postingId,
      ...(fenced ? [input.leaseOwner as string] : []),
    ],
  );
  return rows.length > 0;
}

/**
 * Task #776: yields a posting whose ladder stopped before a stage because the host spacing had not elapsed. NOT an attempt:
 * attempt_count and last_attempt_at are untouched. The record stays `pending` (ADR-0083: `throttled` is fresh 429/Retry-After evidence only), due at `nextRetryAt`, the lease and the
 * live method are released, and `evidence.resume` keeps the exact next stage plus the prior-stage evidence. Fenced by the lease owner.
 */

/** yieldRetrySync through the DbDriver (Issue #822): `db` is the `tx` of the caller's DbDriver.transaction, so the yield joins that one atomic unit. */
export async function yieldRetry(db: DbDriver, postingId: number, input: { nextRetryAt: string; resume: unknown; now: string; leaseOwner?: string }): Promise<boolean> {
  const fenced = input.leaseOwner !== undefined;
  const rows = await db.query<{ id: number }>(
    `UPDATE retrieval_retries
        SET status = 'pending', reason = 'paced_wait', next_retry_at = ?, evidence = ?, updated_at = ?,
            lease_owner = NULL, lease_expires_at = NULL, current_method = NULL, current_method_at = NULL
      WHERE posting_id = ?${fenced ? " AND lease_owner = ?" : ""} AND NOT retry_exhausted RETURNING id`,
    [input.nextRetryAt, JSON.stringify({ resume: input.resume }), input.now, postingId, ...(fenced ? [input.leaseOwner as string] : [])],
  );
  return rows.length > 0;
}

/** Live checkpoint of the method/stage a posting is being retrieved with right now (Task #708); cleared when the attempt settles. */
export async function setCurrentMethod(db: DbDriver, postingId: number, method: string | null, nowIso: string, leaseOwner?: string): Promise<boolean> {
  // Fenced like recordAttempt: only the live lease holder may write the telemetry; a stale worker (lease expired, taken over or
  // released) is a no-op and can never overwrite what the current owner checkpointed.
  const fenced = leaseOwner !== undefined;
  const rows = await db.query<{ id: number }>(
    `UPDATE retrieval_retries SET current_method = ?, current_method_at = ? WHERE posting_id = ?${fenced ? " AND lease_owner = ?" : ""} RETURNING id`,
    [method, method === null ? null : nowIso, postingId, ...(fenced ? [leaseOwner as string] : [])]);
  return rows.length > 0;
}

/** Removes the record (the retrieval was verified, or the posting left the retrieval flow). False when none existed. */
export async function resolveRetry(db: DbDriver, postingId: number, leaseOwner?: string): Promise<boolean> {
  const fenced = leaseOwner !== undefined;
  return (await db.query(
    `DELETE FROM retrieval_retries WHERE posting_id = ?${fenced ? " AND lease_owner = ?" : ""} RETURNING id`,
    [postingId, ...(fenced ? [leaseOwner as string] : [])],
  )).length > 0;
}

export async function getRetry(db: DbDriver, postingId: number): Promise<RetryRecord | null> {
  const rows = await db.query<RetryRow>("SELECT * FROM retrieval_retries WHERE posting_id = ?", [postingId]);
  return rows[0] ? toRecord(rows[0]) : null;
}

/** Reason a record carries when it was registered by the backlog sweep (Story #451); every other reason is a priority record. */
export const BACKLOG_REASON = "backlog";
/** Reason a record carries when it was registered at enrichment time (Story #451). */
export const NEW_POSTING_REASON = "new_posting";

/**
 * Pending records whose time has come; `provider` narrows to one lane. Order of service (ADR-0072, Task #705): the canonical
 * global FIFO of execution-order.ts: eligibility time (`next_retry_at`), then posting id. Whether a record was attempted before
 * is not an ordering key: a recoverable posting is eligible later and so rotates behind the work eligible now, and a backlog
 * item registered earlier is served before newer arrivals, so nothing starves; FIFO needs no reservation knob.
 */
export async function listDue(db: DbDriver, opts: { now: string; provider?: string; limit?: number; postingIds?: number[]; includeExhausted?: boolean }): Promise<RetryRecord[]> {
  const ids = (opts.postingIds ?? []).filter((n) => Number.isInteger(n));
  const only = opts.postingIds ? ` AND posting_id IN (${ids.length ? ids.join(",") : "NULL"})` : "";
  // `throttled` (Story #613) is ready work like `pending`: it is only held back by its own next_retry_at.
  const exhausted = opts.includeExhausted ? "" : " AND NOT retry_exhausted";
  const base = (opts.provider ? "status IN ('pending','throttled')" + exhausted + " AND next_retry_at <= ? AND provider = ?" : "status IN ('pending','throttled')" + exhausted + " AND next_retry_at <= ?") + only;
  const params: (string | number)[] = opts.provider ? [opts.now, opts.provider] : [opts.now];
  return (await db.query<RetryRow>(
    `SELECT * FROM retrieval_retries WHERE ${base} ORDER BY ${EXECUTION_ORDER_SQL}${opts.limit ? " LIMIT ?" : ""}`,
    opts.limit ? [...params, opts.limit] : params,
  )).map(toRecord);
}

/** Providers that have at least one pending record, with how many and the earliest due time. */
export async function listPendingProviders(db: DbDriver, includeExhausted = false): Promise<{ provider: string; pending: number; earliestDueAt: string }[]> {
  // Lanes that never ran, then the least recently served: with a cap on parallel lanes this rotation reaches every host.
  const rows = await db.query<{ provider: string; pending: number; earliest: string }>(
    `SELECT provider, COUNT(*) AS pending, MIN(next_retry_at) AS earliest
       FROM retrieval_retries WHERE status IN ('pending','throttled') ${includeExhausted ? "" : "AND NOT retry_exhausted"} GROUP BY provider
      ORDER BY MAX(last_attempt_at) IS NOT NULL, MAX(last_attempt_at), provider`,
  );
  return rows.map((r) => ({ provider: r.provider, pending: r.pending, earliestDueAt: r.earliest }));
}

export async function listByStatus(db: DbDriver, status: RetryStatus): Promise<RetryRecord[]> {
  return (await db.query<RetryRow>("SELECT * FROM retrieval_retries WHERE status = ? ORDER BY updated_at DESC, id", [status])).map(toRecord);
}

/** Counts per status, plus the flag-derived and class-derived subsets the operational views need. */
export async function countRetries(db: DbDriver): Promise<{ byStatus: Record<RetryStatus, number>; rateLimited: number; retryExhausted: number }> {
  const byStatus = Object.fromEntries(RETRY_STATUSES.map((s) => [s, 0])) as Record<RetryStatus, number>;
  for (const r of await db.query<{ status: RetryStatus; n: number }>("SELECT status, COUNT(*) AS n FROM retrieval_retries GROUP BY status")) byStatus[r.status] = r.n;
  const [extra] = await db.query<{ rate_limited: number; exhausted: number }>(
    `SELECT COUNT(*) FILTER (WHERE status IN ('pending','throttled') AND failure_class = 'rate_limited') AS rate_limited,
            COUNT(*) FILTER (WHERE retry_exhausted) AS exhausted FROM retrieval_retries`,
  );
  return { byStatus, rateLimited: extra?.rate_limited ?? 0, retryExhausted: extra?.exhausted ?? 0 };
}

/**
 * Manual "Retry now" (pending, unverifiable and mismatch, so a corrected posting can be re-read through the guard): the records become pending and due at `now`, with a fresh retry window (attempts back to zero,
 * exhaustion cleared, cycle + 1). The posting becomes immediately due; no provider-wide timing state exists. Returns the affected ids.
 */
export async function retryNow(db: DbDriver, postingIds: number[], now: string): Promise<number[]> {
  const done: number[] = [];
  await db.transaction(async (tx) => {
    for (const postingId of postingIds) {
      const rows = await tx.query<{ posting_id: number }>(
        `UPDATE retrieval_retries
            SET status = 'pending', next_retry_at = ?, attempt_count = 0, retry_exhausted = FALSE, retry_cycle = retry_cycle + 1,
                first_attempt_at = ?, updated_at = ?
          WHERE posting_id = ? AND status IN ('pending','throttled','unverifiable','mismatch') RETURNING posting_id`,
        [now, now, now, postingId],
      );
      if (rows[0]) done.push(rows[0].posting_id);
    }
  });
  return done;
}

export async function queuedPostingIdsAsync(db: DbDriver, ids: readonly number[]): Promise<number[]> {
  if (ids.length === 0) return [];
  return (await db.query<{ posting_id: number }>(`SELECT posting_id FROM retrieval_retries WHERE posting_id IN (${ids.map(() => "?").join(",")})`, [...ids])).map((r) => r.posting_id);
}
