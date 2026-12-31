// persistence-role: data-operation — one bounded, evidence-gated data change owned by this module and invoked by workflow code; no I/O
// src/revalidation-enrollment.ts — Task #665: every eligible posting has a persisted revalidation schedule.
import type { DbDriver } from "./db/driver.ts";

// Same codes liveness-revalidation.ts counts as "verified" (kept here so the retrieval worker can enroll without a cycle).
const VERIFIED_CODES = ["retrieval_verified", "revalidation_live"];

/**
 * Task #665 (PO + GPT 2026-10-14): every eligible posting has a persisted revalidation row, so "never revalidated" is visible
 * and scheduled, not implied. Backfills the gaps: due one interval after its last proof, or now when it has none.
 */
export async function ensureRevalidationRows(db: DbDriver, now: string, intervalHours: number): Promise<number> {
  const rows = await db.query<{ posting_id: number; checked_at: string | null }>(
    `SELECT p.id AS posting_id, (SELECT MAX(jl.checked_at) FROM job_liveness jl WHERE jl.posting_id = p.id AND jl.result = 'active' AND jl.code IN (${VERIFIED_CODES.map((c) => `'${c}'`).join(",")})) AS checked_at
       FROM postings p LEFT JOIN posting_revalidation rv ON rv.posting_id = p.id
      WHERE p.queue_state = 'pending' AND p.onboarding_hold IS NULL AND rv.posting_id IS NULL`);
  for (const r of rows) {
    const next = r.checked_at ? new Date(Date.parse(r.checked_at) + intervalHours * 3_600_000).toISOString() : now;
    await db.exec("INSERT INTO posting_revalidation (posting_id, next_liveness_check, last_liveness_check, check_count, expiry_reads, last_outcome, last_reason, updated_at) VALUES (?, ?, ?, 0, 0, NULL, NULL, ?) ON CONFLICT DO NOTHING",
      [r.posting_id, next, r.checked_at, now]);
  }
  return rows.length;
}

