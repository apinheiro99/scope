// src/posting-identity-conflict.ts — finds and records provider identity conflicts among the postings already stored
// (Taiga SCOPE Story #382, Issues #349/#350). New postings are recorded at ingestion by posting-enrichment.ts; this is the
// historical side: the same rule applied to what is already in the database, idempotent and without merging or removing
// anything. The rule: postings that share one job identity key of a provider that preserves title conflicts
// (`keepsBothOnTitleConflict`) and whose titles contradict each other are an identity conflict.
import type { DbDriver } from "./db/driver.ts";
import { buildPlan, incompatiblePairs } from "./posting-consolidation.ts";
import { identityProvider, keepsBothOnTitleConflict } from "./posting-identity.ts";
import { registerConflict, type RegisterConflict } from "./posting-identity-conflict-store.ts";
import type { ReadQuery } from "./posting-duplicate-store.ts";

/** Pairs that are identity conflicts today, whether or not they are recorded yet. Read-only. */
export async function findConflictCandidates(q: ReadQuery): Promise<RegisterConflict[]> {
  const plan = await buildPlan(q);
  const out: RegisterConflict[] = [];
  for (const g of [...plan.executable, ...plan.blocked]) {
    if (!keepsBothOnTitleConflict(g.key)) continue;
    const title = new Map(g.members.map((m) => [m.id, m.title]));
    for (const [a, b] of incompatiblePairs(g.members)) {
      out.push({
        a, b, provider: identityProvider(g.key), identityKey: g.key, reason: "title_incompatible",
        evidence: { titles: { [a]: title.get(a) ?? null, [b]: title.get(b) ?? null }, detectedBy: "backfill" },
      });
    }
  }
  return out;
}

/** Records every candidate; a pair that is already recorded is left as it is. */
export async function backfillConflicts(db: DbDriver): Promise<{ candidates: number; created: number }> {
  const candidates = await findConflictCandidates(db);
  let created = 0;
  for (const c of candidates) if ((await registerConflict(db, c)).created) created++;
  return { candidates: candidates.length, created };
}
