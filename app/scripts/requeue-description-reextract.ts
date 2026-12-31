#!/usr/bin/env node
// persistence-role: tool — operational CLI procedure under scripts/ (plan/apply/repair/rehearsal); not imported by product code
// scripts/requeue-description-reextract.ts — puts the postings whose verified retrieval stored the page's raw text (menu,
// login form...) as a description back in the retrieval queue, so the SCOPE worker reads them again through the same ladder
// and guard and stores the structured description. Taiga SCOPE Story #495 follow-up (Issue: verified description).
//
//   node scripts/requeue-description-reextract.ts [--db path] [--apply]
//
// Dry run by default. Idempotent (registerRetry never touches an existing record). Nothing is retried here: the worker does it
// at the provider pace. The old facts row stays as history; the new one supersedes it for ranking.
import { DbDriver, runtimeDatabaseTarget } from "../src/db/driver.ts";
import { registerRetry } from "../src/retrieval-retry-store.ts";
import { getQueuedPosting } from "../src/posting-queue-store.ts";
import { providerLaneKey } from "../src/retrieval-retry-worker.ts";

const argv = process.argv.slice(2);
const dbArgAt = argv.indexOf("--db");
const dbArg = dbArgAt >= 0 ? argv[dbArgAt + 1] : undefined;
const dbPath = runtimeDatabaseTarget(dbArg);
const apply = argv.includes("--apply");

const db = new DbDriver(dbPath);
try {
  // Affected = the posting's CURRENT fact (latest row, the same "ORDER BY id DESC LIMIT 1" truth ranking and the posting store read)
  // is a retrieval-worker (heuristic) row whose description is the raw page text. A superseded bad row never selects a posting.
  const latest = await db.query<{ posting_id: number; description: string | null }>(`
    SELECT f.posting_id, f.description
      FROM posting_facts f
      JOIN posting_snapshots s ON s.id = f.snapshot_id
     WHERE f.id = (SELECT MAX(id) FROM posting_facts WHERE posting_id = f.posting_id)
       AND f.extraction_method = 'heuristic' AND s.content_type = 'application/vnd.scope.retrieval+json'
       AND f.description IS NOT NULL
     ORDER BY f.posting_id`);
  // Chrome = a menu/login control standing on a line of its own, exact text and capitalisation. SQL LIKE matched prose
  // ("users can sign in") because it is case-insensitive and substring-based (Issue #861).
  const CHROME_LINES = new Set(["Skip to main content", "Sign in", "Join now"]);
  const rows = latest.filter((r) => (r.description ?? "").split(/\r?\n/).some((line) => CHROME_LINES.has(line.trim())));
  const now = new Date().toISOString();
  const out = { affected: rows.length, ids: rows.map((r) => r.posting_id), queued: 0, alreadyQueued: 0, skipped: 0, dryRun: !apply, db: dbPath };
  for (const r of rows) {
    const p = await getQueuedPosting(db, r.posting_id);
    if (!p?.url) { out.skipped++; continue; }
    if (!apply) { out.queued++; continue; }
    const { created } = await registerRetry(db, {
      postingId: r.posting_id, provider: providerLaneKey(p.url), failureClass: "reprocess", reason: "description_reextract", now,
    });
    if (created) out.queued++;
    else out.alreadyQueued++;
  }
  console.log(JSON.stringify(out));
} finally {
  await db.close();
}
