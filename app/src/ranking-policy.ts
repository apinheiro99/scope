// src/ranking-policy.ts — pure ranking policy shared by the ranking stage and the read model
// (Taiga Story #195). Candidacy is matched with the tracker key (src/postings/url-key.mjs), which keeps identity
// query params such as gh_jid (Issue #243).
// @ts-expect-error legacy .mjs without types
import urlKey from "./postings/url-key.mjs";

// Candidacy states beyond "not yet applied": they no longer compete for the top of the queue but stay visible.
export const APPLIED_OR_LATER = new Set(["Applied", "Responded", "Interview", "Offer", "Hired", "Rejected", "Discarded", "SKIP"]);

const EXPIRED_PENALTY = 1000;
const APPLIED_PENALTY = 500;

/** List order: the match percentage; an expired posting or one already applied to goes to the end but is never dropped. */
export function computeRankScore(matchPercent: number, livenessResult: string | null, applicationStatus: string): number {
  return matchPercent - (livenessResult === "expired" ? EXPIRED_PENALTY : 0) - (APPLIED_OR_LATER.has(applicationStatus) ? APPLIED_PENALTY : 0);
}

/** Applications by tracker key; a posting URL is looked up with the same key (query identity preserved). */
export function applicationStatusFor(appByKey: Map<string, string>, url: string | null): string {
  const key = url ? urlKey(url) : "";
  return (key && appByKey.get(key)) || "not_applied";
}

export function applicationKeyMap(rows: { url: string; status: string }[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const r of rows) { const k = urlKey(r.url); if (k) m.set(k, r.status); }
  return m;
}

