// persistence-role: data-operation — one bounded, evidence-gated data change owned by this module and invoked by workflow code; no I/O
// src/posting-identity-repair.ts — repairs the title and company of a posting whose pairing with its link was wrong.
// Taiga SCOPE Story #487 / Task #491 (Issue #486). The cause (digest subject copied to every link) is fixed in
// digest-blocks.ts; this repairs rows written before the fix, only where the evidence names the job behind the stored link.
//
// What changes: `postings.title`, `postings.company_id`, plus one new snapshot and one new fact row that record the
// source of the values and the values they replace. What never changes: `posting_sources` (canonical_url, provider,
// job id), the posting id, queue state, applications, status events, older facts and snapshots. Every item carries its
// expected current values: a posting that changed since the plan was made is skipped, so a re-run is a no-op.
import type { DbDriver } from "./db/driver.ts";
import { getOrCreateCompany } from "./company-store.ts";
import { insertFacts, recordSnapshot } from "./posting-store.ts";
import { retrievalIdKey } from "./posting-identity-guard.ts";

export const IDENTITY_REPAIR_CONTENT_TYPE = "application/vnd.scope.identity-repair+json";
export const IDENTITY_REPAIR_METHOD = "identity-repair";

export interface IdentityRepairItem {
  postingId: number;
  /** Values the plan was made against; a different current value means "changed since", and the item is skipped. */
  expected: { title: string; company: string | null };
  /** The job's own title and company, read from evidence that names the job id behind the stored link. */
  corrected: { title: string; company: string; location?: string | null };
  /** Provider job key (`linkedin:<id>`) the evidence proves; must equal the key of the posting's stored URL. */
  jobKey: string;
  /** Where the corrected values come from (file, message id, ...). Stored on the snapshot. */
  evidence: Record<string, unknown>;
}

export interface IdentityRepairOutcome {
  postingId: number;
  status: "repaired" | "would_repair" | "skipped";
  reason?: string;
}

interface PostingRow { id: number; title: string; company: string | null }
interface SourceRow { id: number; canonical_url: string | null }

/** Applies (or, with `dryRun`, only checks) the repair items in ONE transaction. Returns one outcome per item. */
export function repairPostingIdentity(db: DbDriver, items: IdentityRepairItem[], opts: { dryRun: boolean }): Promise<IdentityRepairOutcome[]> {
  return db.transaction(async (tx) => {
    const out: IdentityRepairOutcome[] = [];
    for (const it of items) {
      const skip = (reason: string) => out.push({ postingId: it.postingId, status: "skipped", reason });
      if (!it.corrected.title.trim() || !it.corrected.company.trim()) { skip("empty_corrected_value"); continue; }
      const rows = await tx.query<PostingRow>(
        `SELECT p.id, p.title, c.name AS company FROM postings p LEFT JOIN companies c ON c.id = p.company_id WHERE p.id = ?`, [it.postingId]);
      const p = rows[0];
      if (!p) { skip("posting_not_found"); continue; }
      if (p.title !== it.expected.title || (p.company ?? null) !== (it.expected.company ?? null)) { skip("changed_since_plan"); continue; }
      const sources = await tx.query<SourceRow>("SELECT id, canonical_url FROM posting_sources WHERE posting_id = ? ORDER BY id", [it.postingId]);
      const matching = sources.filter((s) => retrievalIdKey(s.canonical_url) === it.jobKey);
      if (matching.length === 0) { skip("evidence_does_not_name_the_stored_link"); continue; }
      if (opts.dryRun) { out.push({ postingId: it.postingId, status: "would_repair" }); continue; }

      const companyId = await getOrCreateCompany(tx, it.corrected.company);
      const now = new Date().toISOString();
      await tx.exec("UPDATE postings SET title = ?, company_id = ?, updated_at = ? WHERE id = ?", [it.corrected.title, companyId, now, it.postingId]);
      const snapshotId = await recordSnapshot(tx, {
        postingSourceId: matching[0].id, contentType: IDENTITY_REPAIR_CONTENT_TYPE, sourceMethod: IDENTITY_REPAIR_METHOD, captureStatus: "success",
        payload: JSON.stringify({ jobKey: it.jobKey, previous: it.expected, corrected: it.corrected, evidence: it.evidence }),
      });
      await insertFacts(tx, { postingId: it.postingId, snapshotId, title: it.corrected.title, companyName: it.corrected.company, location: it.corrected.location ?? null, extractionMethod: "verbatim" });
      out.push({ postingId: it.postingId, status: "repaired" });
    }
    return out;
  });
}
