// persistence-role: data-operation — one bounded, evidence-gated data change owned by this module and invoked by workflow code; no I/O
// src/retrieval-send-to-onboarding.ts — "Send to onboarding" (PO decision 2026-10-14): a posting the PO reviewed in the Expired
// box and found NOT expired goes back to the pending queue, held for onboarding, with its retry row resolved. It never
// deletes anything, never touches identity or content, and only accepts postings that are in the retrieval queue.
import type { DbDriver } from "./db/driver.ts";
import { expiredCertainty, isRecheckCandidate } from "./expired-certainty.ts";

export const SENT_BACK_HOLD_REASON = "expired_misjudged";

/** Holds a pending posting out of the eligible queue for onboarding (Task #665: a revalidation that found another job). Reversible, deletes nothing. */
export async function holdForOnboarding(db: DbDriver, postingId: number, reason: string): Promise<void> {
  await db.exec("UPDATE postings SET queue_state = 'pending', onboarding_hold = COALESCE(onboarding_hold, ?) WHERE id = ?", [reason, postingId]);
}

export interface SendToOnboardingResult { sent: number[]; refused: { postingId: number; reason: string }[] }

export async function sendToOnboarding(db: DbDriver, postingIds: number[]): Promise<SendToOnboardingResult> {
  const sent: number[] = [];
  const refused: { postingId: number; reason: string }[] = [];
  for (const id of postingIds) {
    const row = (await db.query<{ status: string; queue_state: string }>(
      "SELECT r.status, p.queue_state FROM retrieval_retries r JOIN postings p ON p.id = r.posting_id WHERE r.posting_id = ?", [id]))[0];
    if (!row) { refused.push({ postingId: id, reason: "not_in_retrieval_queue" }); continue; }
    if (row.status !== "expired") { refused.push({ postingId: id, reason: "not_in_expired_view" }); continue; }
    await db.transaction(async (tx) => {
      await tx.exec("UPDATE postings SET queue_state = 'pending', onboarding_hold = COALESCE(onboarding_hold, ?) WHERE id = ?", [SENT_BACK_HOLD_REASON, id]);
      await tx.exec("DELETE FROM retrieval_retries WHERE posting_id = ?", [id]);
    });
    sent.push(id);
  }
  return { sent, refused };
}

export const LOW_CERTAINTY_HOLD_REASON = "expired_low_certainty";

/**
 * Epic #608 (PO + GPT 2026-10-14): an Expired row that rests only on page text below the auto-delete certainty is unresolved, not
 * terminal. It goes back to held (retry row pending, evidence kept) so the same lane/ladder/guard re-decides it. Proven terminal rows (404/410/explicit text, 100)
 * and rows with no expiry signal stay. Nothing is deleted; `dryRun` only lists.
 */
export async function routeLowCertaintyExpired(db: DbDriver, opts: { dryRun?: boolean; limit?: number; includeProven?: boolean; reason?: string } = {}): Promise<{ routed: number[]; kept: number }> {
  const rows = await db.query<{ posting_id: number; http_status: number | null; reason: string | null; failure_class: string; recheck_count: number }>(
    "SELECT r.posting_id, r.http_status, r.reason, r.failure_class, r.recheck_count FROM retrieval_retries r JOIN postings p ON p.id = r.posting_id WHERE r.status = 'expired' AND p.queue_state = 'expired' AND p.onboarding_hold IS NULL ORDER BY r.posting_id");
  // includeProven: the one-time legacy reconciliation (PO 2026-10-14) re-decides rows with proof too, through the same engine.
  const low = rows.filter((r) => {
    const c = expiredCertainty({ httpStatus: r.http_status, reason: r.reason, failureClass: r.failure_class, attemptCount: r.recheck_count });
    return opts.includeProven ? true : isRecheckCandidate(c);
  });
  const picked = (opts.limit ? low.slice(0, opts.limit) : low).map((r) => r.posting_id);
  if (!opts.dryRun) {
    const now = new Date().toISOString();
    for (const id of picked) {
      // The retry row stays (its evidence is history) and becomes a pending one, which is what the lane's ladder picks up.
      await db.transaction(async (tx) => {
        await tx.exec("UPDATE postings SET queue_state = 'pending', onboarding_hold = COALESCE(onboarding_hold, ?) WHERE id = ?", [opts.reason ?? LOW_CERTAINTY_HOLD_REASON, id]);
        await tx.exec("UPDATE retrieval_retries SET status = 'pending', next_retry_at = ?, recheck_next_at = NULL, retry_exhausted = FALSE, updated_at = ? WHERE posting_id = ?", [now, now, id]);
      });
    }
  }
  return { routed: picked, kept: rows.length - picked.length };
}
