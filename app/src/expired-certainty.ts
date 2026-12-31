// src/expired-certainty.ts — how sure SCOPE is that a posting is really expired (PO + GPT decision 2026-10-14, Epic #608).
// Pure and read-only: certainty comes from the evidence of the retry row, never from the number of tries alone.
//   HTTP 404/410                          -> 100 (deterministic, one read is enough)
//   explicit "no longer available" text   -> 100 (provider-native, rendered; 429/login/challenge still excluded)
//   expired text, 1 / 2 / 3+ reads        -> 60 / 80 / 95
//   429, bot wall, login, challenge, ...  -> never counted as an expiry signal (certainty 0)
// Auto-delete (not built here) is allowed only at >= AUTO_DELETE_CERTAINTY; it is a separate, PO-gated step.
export const AUTO_DELETE_CERTAINTY = 95;
export const EXPIRED_TEXT_CERTAINTY = [60, 80, 95] as const;

export interface ExpiredEvidence {
  httpStatus: number | null;
  reason: string | null;
  failureClass: string | null;
  /** Consistent reads that concluded "expired". */
  attemptCount: number;
}

export interface ExpiredCertainty { certainty: number; basis: "http_gone" | "expired_explicit" | "expired_text" | "no_expiry_signal"; reads: number }

const NEVER_COUNTS = /(429|rate_limit|bot_wall|blocked|login|challenge|captcha|forbidden|not_fetched|403)/i;

export function expiredCertainty(e: ExpiredEvidence): ExpiredCertainty {
  if (e.httpStatus === 404 || e.httpStatus === 410) return { certainty: 100, basis: "http_gone", reads: Math.max(e.attemptCount, 1) };
  // The reason of the last read decides; the failure class only names how the row entered the queue.
  const signal = `${e.reason ?? ""} ${e.failureClass ?? ""}`;
  if (NEVER_COUNTS.test(e.reason ?? "") || e.httpStatus === 429 || e.httpStatus === 403) return { certainty: 0, basis: "no_expiry_signal", reads: 0 };
  // An explicit, provider-written "this job is no longer available" on a rendered page is as strong as a 404/410.
  if (/expired_text_explicit/.test(e.reason ?? "")) return { certainty: 100, basis: "expired_explicit", reads: Math.max(e.attemptCount, 1) };
  if (/expired|listing_or_expired|no_longer|closed/i.test(signal)) {
    const reads = Math.max(e.attemptCount, 1);
    return { certainty: EXPIRED_TEXT_CERTAINTY[Math.min(reads, 3) - 1], basis: "expired_text", reads };
  }
  return { certainty: 0, basis: "no_expiry_signal", reads: 0 };
}

/**
 * Task #664: an expired row is NOT terminal while its certainty rests on page text and is below the auto-delete bar
 * (60 -> 80 -> 95). Only those rows are rechecked in the background; 100 (404/410/explicit text) and 0 (no signal) are not.
 */
export function isRecheckCandidate(c: ExpiredCertainty): boolean {
  return c.basis === "expired_text" && c.certainty < AUTO_DELETE_CERTAINTY;
}

/** When the next recheck is due: the persisted schedule, else the settle time + the configured interval (null when unknown). */
export function recheckDueAt(row: { recheckNextAt: string | null; updatedAt: string }, intervalHours: number | null): string | null {
  if (row.recheckNextAt) return row.recheckNextAt;
  if (intervalHours === null) return null;
  return new Date(Date.parse(row.updatedAt) + intervalHours * 3_600_000).toISOString();
}
