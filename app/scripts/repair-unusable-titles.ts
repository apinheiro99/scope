#!/usr/bin/env node
// persistence-role: tool — operational CLI procedure under scripts/ (plan/apply/repair/rehearsal); not imported by product code
// scripts/repair-unusable-titles.ts — one-off, evidence-gated repair of postings whose stored title is a placeholder
// ("source: JobLeads", empty, unknown...). Taiga SCOPE Story #453 / Task #476 (Issues #247, #307), PO decision 2026-10-13.
//
// For each such posting the page behind its stored link is read through the canonical ladder; the title and company are
// taken from the page's own structured data only when the page names the same provider job id as the stored link. The
// change itself is src/posting-identity-repair.ts (previous values and evidence kept in a snapshot, one transaction, a
// changed posting is skipped), and every repaired posting is sent back through the retrieval queue so the Identity Guard
// verifies it with the corrected title. Postings with an application or an identity conflict are left alone.
//   node scripts/repair-unusable-titles.ts            # plan only (dry run, reads pages, writes nothing)
//   node scripts/repair-unusable-titles.ts --apply    # apply, after a verified backup
import { DbDriver, runtimeDatabaseTarget } from "../src/db/driver.ts";
import { retrievalIdKey } from "../src/posting-identity-guard.ts";
import { htmlToStructuredText } from "../src/description-text.ts";
import { repairPostingIdentity, type IdentityRepairItem } from "../src/posting-identity-repair.ts";
import { readRetryPolicy } from "../src/retrieval-retry-config.ts";
import { browserExecutor, httpExecutor } from "../src/retrieval-executors.ts";
import { deriveRetrievalUrl } from "../src/retrieval-ladder.ts";
import { registerRetry, resolveRetry } from "../src/retrieval-retry-store.ts";
import { providerLaneKey } from "../src/retrieval-retry-worker.ts";

const apply = process.argv.includes("--apply");
const UNUSABLE = /^(source:.*|unknown|untitled|n\/a|)$/i;

const db = new DbDriver(runtimeDatabaseTarget());
const policy = await readRetryPolicy(db);
// The ladder stops at `stored_title_unusable` without handing back the page, so the page is read with the same stage
// executors it uses (plain HTTP, then Firefox) and the same extractor.
const stages = [
  httpExecutor({ timeoutMs: policy.httpTimeoutMs }),
  browserExecutor({ stage: "firefox", timeoutMs: policy.browserTimeoutMs, hydrationWaitMs: policy.browserHydrationMs }),
];
async function readPage(url: string, posting: { url: string; title: string; company: string | null }) {
  let last: any = null;
  for (const st of stages) {
    const r: any = await st.run(deriveRetrievalUrl(url), posting);
    last = r;
    if (r.page?.structured && r.page.titles?.length) return { ...r, stage: st.stage };
    if (r.httpStatus === 404 || r.httpStatus === 410) return { ...r, stage: st.stage };
  }
  return last;
}

const rows = await db.query<{ id: number; title: string; company: string | null; url: string }>(
  `SELECT p.id, p.title, c.name AS company, ps.canonical_url AS url
     FROM postings p LEFT JOIN companies c ON c.id = p.company_id
     JOIN posting_sources ps ON ps.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = p.id)
    WHERE ps.canonical_url IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.posting_id = p.id)
      AND NOT EXISTS (SELECT 1 FROM posting_identity_conflicts k WHERE k.posting_low = p.id OR k.posting_high = p.id)`,
);
const targets = rows.filter((r) => UNUSABLE.test((r.title ?? "").trim()));
console.log(`postings with an unusable title and no protected history: ${targets.length}`);

const items: IdentityRepairItem[] = [];
const left: { id: number; why: string }[] = [];
for (const t of targets) {
  const key = retrievalIdKey(t.url);
  if (!key) { left.push({ id: t.id, why: "no_provider_job_id_in_link" }); continue; }
  const o: any = await readPage(t.url, { url: t.url, title: t.title, company: t.company });
  const page = o?.page;
  const jobId = key.split(":").pop()!;
  // Structured-data values may still carry entities (&amp;): read them as text.
  const title = htmlToStructuredText((page?.titles?.[0] as string | undefined) ?? "").replace(/\s+/g, " ").trim();
  const company = htmlToStructuredText((page?.company as string | undefined) ?? "").replace(/\s+/g, " ").trim();
  if (!page?.structured || !title || !company) { left.push({ id: t.id, why: `no_structured_title_company(http ${o?.httpStatus ?? "-"})` }); continue; }
  if (page.identifier && !String(page.identifier).toLowerCase().includes(jobId.slice(0, 12))) { left.push({ id: t.id, why: "page_names_another_job" }); continue; }
  if (UNUSABLE.test(title)) { left.push({ id: t.id, why: "page_title_unusable" }); continue; }
  items.push({
    postingId: t.id, expected: { title: t.title, company: t.company }, corrected: { title, company }, jobKey: key,
    evidence: { source: "page-structured-data", retrievalUrl: o.retrievalUrl, stage: o.stage, identifier: page.identifier ?? null, httpStatus: o.httpStatus ?? null },
  });
}
console.log(`repairable: ${items.length}; left alone: ${left.length}`);
for (const l of left) console.log(`  left #${l.id}: ${l.why}`);
for (const i of items.slice(0, 6)) console.log(`  #${i.postingId}: "${i.expected.title}" / ${i.expected.company} -> "${i.corrected.title}" / ${i.corrected.company}`);

const outcomes = await repairPostingIdentity(db, items, { dryRun: !apply });
const counts: Record<string, number> = {};
for (const o of outcomes) counts[o.status] = (counts[o.status] ?? 0) + 1;
console.log("result", JSON.stringify(counts));
if (apply) {
  const repaired = outcomes.filter((o) => o.status === "repaired").map((o) => o.postingId);
  const now = new Date().toISOString();
  for (const id of repaired) {
    const u = rows.find((r) => r.id === id)!.url;
    await resolveRetry(db, id);
    await registerRetry(db, { postingId: id, provider: providerLaneKey(u), failureClass: "reprocess", reason: "identity_repaired", now });
  }
  console.log(`repaired postings sent back through the queue: ${repaired.length}`);
}
await db.close();
