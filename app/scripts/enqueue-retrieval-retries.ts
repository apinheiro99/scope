#!/usr/bin/env node
// scripts/enqueue-retrieval-retries.ts — registers postings in the retrieval retry queue from an explicit classification file.
// Taiga SCOPE Story #495 / Task #502 (Issue #494). The permanent producer is the enrichment integration (Story #451); until it
// exists this is the one-off, operator-invoked way to seed the queue with a population someone already classified (the 49
// LinkedIn postings left unverifiable by HTTP 429 / not fetched in Story #450, REP-0081).
//
//   node scripts/enqueue-retrieval-retries.ts --from <classification.json> [--reasons http_429,not_fetched] [--db <path>] [--apply]
//   node scripts/enqueue-retrieval-retries.ts --from <classification.json> --settled [--db <path>] [--apply]
//
// --settled registers the postings the classification already settled (provider-proven expiry, and links that are not a job
// at all) as terminal records, so the configured policy (expired_action, ...) and the Pipeline views act on them through the
// same mechanism as everything else: `node scripts/sweep-retrieval-policies.ts [--dry-run]`.
//
// Dry run by default: it reports what it would register. --apply writes through registerRetry (idempotent per posting).
// Against the operational database, take a verified backup first (maintenance API) and say so when applying.
import { readFileSync } from "node:fs";
import { DbDriver, runtimeDatabaseTarget } from "../src/db/driver.ts";
import { recordAttempt, registerRetry } from "../src/retrieval-retry-store.ts";
import { getQueuedPosting } from "../src/posting-queue-store.ts";
import { providerLaneKey } from "../src/retrieval-retry-worker.ts";

interface ClassifiedPosting {
  posting_id: number;
  stored_url: string | null;
  class: string;
  reason: string | null;
}

const argv = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

const from = arg("--from");
if (!from) {
  console.error("usage: node scripts/enqueue-retrieval-retries.ts --from <classification.json> [--reasons a,b] [--db path] [--apply]");
  process.exit(2);
}
const settled = argv.includes("--settled");
const reasons = new Set((arg("--reasons") ?? "http_429,not_fetched").split(",").map((r) => r.trim()).filter(Boolean));
const apply = argv.includes("--apply");
const dbPath = runtimeDatabaseTarget();

const rows = JSON.parse(readFileSync(from, "utf8")) as ClassifiedPosting[];
const SETTLED_REASONS = new Set(["expired_redirect", "expired_text", "url_is_not_a_job_link"]);
const selected = settled
  ? rows.filter((r) => r.reason !== null && SETTLED_REASONS.has(r.reason) && (r.class === "expired" || r.class === "unverifiable"))
  : rows.filter((r) => r.class === "unverifiable" && r.reason !== null && reasons.has(r.reason));

const db = new DbDriver(dbPath);
try {
  // A dry run never migrates: against the operational database it must not change the schema.
  const now = new Date().toISOString();
  const out = { selected: selected.length, registered: 0, alreadyQueued: 0, skipped: [] as { postingId: number; why: string }[], dryRun: !apply, db: dbPath };
  for (const r of selected) {
    const posting = await getQueuedPosting(db, r.posting_id);
    if (!posting || !posting.url) {
      out.skipped.push({ postingId: r.posting_id, why: "posting_not_found_or_no_url" });
      continue;
    }
    if (!settled && posting.state === "expired") {
      out.skipped.push({ postingId: r.posting_id, why: "already_expired" });
      continue;
    }
    if (settled) {
      const expired = r.class === "expired";
      if (!apply) {
        out.registered++;
        continue;
      }
      const { created } = await registerRetry(db, {
        postingId: r.posting_id, provider: providerLaneKey(posting.url), failureClass: expired ? "listing_or_expired" : "unverifiable", reason: r.reason, now,
      });
      // An expired record is the proof the policy acts on; a non-job link is only unverifiable and is never auto-deleted.
      await recordAttempt(db, r.posting_id, {
        status: expired ? "expired" : "unverifiable", failureClass: expired ? "listing_or_expired" : "unverifiable", reason: r.reason,
        evidence: { source: "story-450-classification", classification: r.class }, now,
      });
      if (created) out.registered++;
      else out.alreadyQueued++;
      continue;
    }
    // Only an HTTP 429 is a rate limit; a posting that was simply not fetched is an unavailable retrieval, not a refusal.
    const failureClass = r.reason === "http_429" ? "rate_limited" : "unavailable";
    if (!apply) {
      out.registered++;
      continue;
    }
    const { created } = await registerRetry(db, {
      postingId: r.posting_id, provider: providerLaneKey(posting.url), failureClass, reason: r.reason, httpStatus: r.reason === "http_429" ? 429 : null, now,
    });
    if (created) out.registered++;
    else out.alreadyQueued++;
  }
  console.log(JSON.stringify(out, null, 2));
} finally {
  await db.close();
}
