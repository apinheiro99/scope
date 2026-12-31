// persistence-role: store — owner of its tables; every statement goes through DbDriver / the caller connection
// src/execution-lease.ts — posting-level leases for onboarding/retrieval work.
// Retrieval work keeps posting-owned leases while every worker class shares the same learned provider-capacity gate.
// The unit of Execution work is the posting. A lease is `lease_owner` + `lease_expires_at` persisted on the work item itself
// (retrieval_retries, or posting_revalidation for the periodic revalidation lane), so it survives a restart and is visible to
// every process.
//
// Provider claims fence one work item and enforce provider capacity in the same transaction. It runs synchronously on the shared connection (no await between the statements, so no other async
// caller of this process can interleave), inside transaction (write lock: no other process can interleave) via DbDriver.transaction, which
// also serializes it against every other async flow of this process and nests as a SAVEPOINT inside the caller's transaction.
// A refused claim changes no scheduling state. Settling is fenced by `lease_owner` (see retrieval-retry-store), and the worker
// keeps the lease alive with a heartbeat for as long as it works, so a worker that is alive cannot be taken over.
import type { DbDriver } from "./db/driver.ts";

export const LEASE_TTL_SECONDS = 300;
/** Heartbeat period: a third of the TTL, so two missed beats are still inside the lease. */
export const LEASE_HEARTBEAT_MS = (LEASE_TTL_SECONDS * 1000) / 3;

export type LeaseTable = "retrieval_retries" | "posting_revalidation";

export interface ClaimInput {
  postingId: number;
  provider: string;
  owner: string;
  now: string;
  concurrency: number;
  spacingSeconds: number;
  ttlSeconds?: number;
  table?: LeaseTable;
  noWait?: boolean;
}

export type ClaimResult =
  /** `startAt` remains for the shared result shape; posting-owned claims start immediately at `now`. */
  | { claimed: true; owner: string; expiresAt: string; startAt: string }
  | { claimed: false; reason: "no_work_item" | "leased" | "provider_concurrency" | "retry_after" | "paced"; retryAt: string | null };

const plus = (iso: string, seconds: number) => new Date(Date.parse(iso) + seconds * 1000).toISOString();

/** Shared provider claim for retrieval work: posting uniqueness + canonical learned provider concurrency. */
export async function claimProviderLease(
  db: DbDriver,
  c: Pick<ClaimInput, "postingId" | "provider" | "owner" | "now" | "ttlSeconds"> & { concurrency: number },
): Promise<ClaimResult> {
  const expiresAt = plus(c.now, c.ttlSeconds ?? LEASE_TTL_SECONDS);
  return db.transaction(async () => {
    // Serialize capacity accounting for this provider on its retry-controller row.
    const ctl = await db.query<{ provider: string }>(
      "SELECT provider FROM provider_retry_capacity WHERE provider = ? FOR UPDATE",
      [c.provider],
    );
    if (ctl.length === 0) throw new Error("retry capacity row missing for provider: " + c.provider);

    const existing = (await db.query<{ owner: string | null; exp: string | null }>(
      "SELECT lease_owner AS owner, lease_expires_at AS exp FROM retrieval_retries WHERE posting_id = ? FOR UPDATE",
      [c.postingId],
    ))[0];
    if (!existing) return { claimed: false, reason: "no_work_item", retryAt: null };
    if (existing.owner && existing.exp && existing.exp > c.now && existing.owner !== c.owner) {
      return { claimed: false, reason: "leased", retryAt: existing.exp };
    }

    const live = Number((await db.query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM retrieval_retries WHERE provider = ? AND lease_owner IS NOT NULL AND lease_expires_at > ? AND posting_id <> ?",
      [c.provider, c.now, c.postingId],
    ))[0]?.n ?? 0);
    if (live >= Math.max(1, c.concurrency)) {
      return { claimed: false, reason: "provider_concurrency", retryAt: null };
    }

    const taken = await db.query<{ posting_id: number }>(
      "UPDATE retrieval_retries SET lease_owner = ?, lease_expires_at = ? " +
      "WHERE posting_id = ? AND (lease_owner IS NULL OR lease_expires_at <= ? OR lease_owner = ?) RETURNING posting_id",
      [c.owner, expiresAt, c.postingId, c.now, c.owner],
    );
    return taken.length
      ? { claimed: true, owner: c.owner, expiresAt, startAt: c.now }
      : { claimed: false, reason: "leased", retryAt: null };
  });
}

/** Fast-path claim: posting uniqueness only. No provider-wide scheduling state is consulted. */
export async function claimPostingLease(
  db: DbDriver,
  c: Pick<ClaimInput, "postingId" | "owner" | "now" | "ttlSeconds" | "table">,
): Promise<ClaimResult> {
  const table: LeaseTable = c.table ?? "retrieval_retries";
  const expiresAt = plus(c.now, c.ttlSeconds ?? LEASE_TTL_SECONDS);
  return db.transaction(async () => {
    const existing = (await db.query<{ owner: string | null; exp: string | null }>(
      `SELECT lease_owner AS owner, lease_expires_at AS exp FROM ${table} WHERE posting_id = ? FOR UPDATE`,
      [c.postingId],
    ))[0];
    if (!existing) return { claimed: false, reason: "no_work_item", retryAt: null };
    if (existing.owner && existing.exp && existing.exp > c.now && existing.owner !== c.owner) {
      return { claimed: false, reason: "leased", retryAt: existing.exp };
    }
    const taken = await db.query<{ posting_id: number }>(
      `UPDATE ${table} SET lease_owner = ?, lease_expires_at = ?
         WHERE posting_id = ? AND (lease_owner IS NULL OR lease_expires_at <= ? OR lease_owner = ?)
         RETURNING posting_id`,
      [c.owner, expiresAt, c.postingId, c.now, c.owner],
    );
    return taken.length
      ? { claimed: true, owner: c.owner, expiresAt, startAt: c.now }
      : { claimed: false, reason: "leased", retryAt: null };
  });
}

/** Extends a live lease (heartbeat). False when the lease is no longer this owner's: the worker must abandon its result. */
export async function renewLease(db: DbDriver, postingId: number, owner: string, now: string, ttlSeconds: number = LEASE_TTL_SECONDS, table: LeaseTable = "retrieval_retries"): Promise<boolean> {
  const rows = await db.query<{ posting_id: number }>(
    `UPDATE ${table} SET lease_expires_at = ? WHERE posting_id = ? AND lease_owner = ? AND lease_expires_at > ? RETURNING posting_id`,
    [plus(now, ttlSeconds), postingId, owner, now]);
  return rows.length > 0;
}

/** Starts the heartbeat of a held lease; the returned function stops it. A lost lease is simply not renewed. */
export function startHeartbeat(db: DbDriver, postingId: number, owner: string, nowIso: () => string, table: LeaseTable = "retrieval_retries"): () => void {
  const timer = setInterval(() => { void renewLease(db, postingId, owner, nowIso(), LEASE_TTL_SECONDS, table).catch(() => undefined); }, LEASE_HEARTBEAT_MS);
  return () => clearInterval(timer);
}

/** True while `owner` still holds a live lease on the posting. */
export async function holdsLease(db: DbDriver, postingId: number, owner: string, now: string, table: LeaseTable = "retrieval_retries"): Promise<boolean> {
  const rows = await db.query<{ n: number }>(`SELECT 1 AS n FROM ${table} WHERE posting_id = ? AND lease_owner = ? AND lease_expires_at > ?`, [postingId, owner, now]);
  return rows.length > 0;
}

/** Releases the lease without settling (the item stays in the queue). Only the owner can release. */
export async function releaseLease(db: DbDriver, postingId: number, owner: string, table: LeaseTable = "retrieval_retries"): Promise<void> {
  const clear = table === "retrieval_retries" ? ", current_method = NULL, current_method_at = NULL" : "";
  await db.exec(`UPDATE ${table} SET lease_owner = NULL, lease_expires_at = NULL${clear} WHERE posting_id = ? AND lease_owner = ?`, [postingId, owner]);
}

/** Live leases of a provider across both work tables (read model / tests). */
export async function liveLeaseCount(db: DbDriver, provider: string, now: string): Promise<number> {
  const a = (await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM retrieval_retries WHERE provider = ? AND lease_owner IS NOT NULL AND lease_expires_at > ?", [provider, now]))[0]?.n ?? 0;
  const b = (await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM posting_revalidation WHERE lease_provider = ? AND lease_owner IS NOT NULL AND lease_expires_at > ?", [provider, now]))[0]?.n ?? 0;
  return a + b;
}
