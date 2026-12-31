// src/recipe-proposal-flow.ts — Task #662: labelled evidence grouped by (lane, board) for BOARD recipe discovery (onboarding-recovery).
// Gone samples: retrieval evidence with expiry proof (excerpt of the page). Live samples: pages kept by verified retrievals.
// Lane-level Strategy is never proposed from here (Task #893); only board scopes are.
import type { DbDriver } from "./db/driver.ts";
import type { ProposalSample } from "./recipe-proposer.ts";
import { RETRIEVAL_SNAPSHOT_METHOD } from "./retrieval-retry-worker.ts";
import { onboardingScopeOf } from "./onboarding-eligibility-store.ts";

export interface ScopedSample extends ProposalSample { postingId: number }
export interface ScopedSamples { provider: string; board: string; samples: ScopedSample[] }

/**
 * Labelled evidence grouped by (lane, board) — the key a recipe is stored under — with the real posting id of every sample,
 * so a canary can be held out from the proposal by posting (Task #685).
 */
export async function collectScopedSamples(db: DbDriver, perLabel = 24): Promise<ScopedSamples[]> {
  const out = new Map<string, ScopedSamples>();
  const add = (url: string | null, s: ScopedSample) => {
    if (!url || s.text.trim().length < 40) return;
    const scope = onboardingScopeOf(url);
    const board = scope.board ?? "";
    const key = `${scope.provider}|${board}`;
    const g = out.get(key) ?? out.set(key, { provider: scope.provider, board, samples: [] }).get(key)!;
    if (g.samples.filter((x) => x.label === s.label).length < perLabel && !g.samples.some((x) => x.postingId === s.postingId)) g.samples.push(s);
  };
  const gone = await db.query<{ posting_id: number; url: string | null; evidence: string | null }>(
    `SELECT r.posting_id, ps.canonical_url AS url, r.evidence FROM retrieval_retries r
       JOIN posting_sources ps ON ps.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = r.posting_id)
      WHERE r.status = 'expired' AND r.evidence IS NOT NULL ORDER BY r.id DESC`);
  for (const g of gone) {
    try {
      const ev = JSON.parse(g.evidence!) as { ladder?: { expiryEvidence?: boolean; excerpt?: string }; excerpt?: string; expiryEvidence?: boolean };
      const excerpt = ev.ladder?.excerpt ?? ev.excerpt;
      if ((ev.ladder?.expiryEvidence ?? ev.expiryEvidence) && excerpt) add(g.url, { label: "gone", text: excerpt, postingId: g.posting_id });
    } catch { /* free-form history; unreadable rows are skipped */ }
  }
  const live = await db.query<{ posting_id: number; url: string | null; payload: string | null }>(
    `SELECT ps.posting_id, ps.canonical_url AS url, s.payload FROM posting_snapshots s JOIN posting_sources ps ON ps.id = s.posting_source_id
      WHERE s.source_method LIKE ? AND s.payload IS NOT NULL ORDER BY s.id DESC`, [`${RETRIEVAL_SNAPSHOT_METHOD}:%`]);
  for (const l of live) {
    try {
      const p = (JSON.parse(l.payload!) as { page?: { text?: string } }).page;
      if (p?.text) add(l.url, { label: "live", text: p.text, postingId: l.posting_id });
    } catch { /* skipped */ }
  }
  return [...out.values()];
}
