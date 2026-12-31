// Marks pending postings that are no longer on their ATS board as expired. Age expiry belongs to the purge (expired-auto-delete.ts).
// Dry run unless --apply.
// Usage: npx tsx scripts/expire-closed-ats.ts [--apply] [--ids=<file>]
import { writeFileSync } from "node:fs";
import { openDriver } from "../src/lib/pipeline-db-path.ts";
import { boardApiUrl, boardRefOf, listedIds, type BoardRef } from "../src/liveness/board-diff.ts";
import { probeOf, probePosting, type Probe } from "../src/liveness/posting-probe.ts";
import { expirePosting } from "../src/liveness-store.ts";

const CONCURRENCY = 4;
// Single-posting checks are one request each: a random slice per run keeps a run short and covers the queue over the cycles.
const SINGLES_PER_RUN = 80;
const apply = process.argv.includes("--apply");
const idsFile = process.argv.find((a) => a.startsWith("--ids="))?.slice(6);

const db = await openDriver();
const rows = await db.query<{ id: number; url: string }>(
  "SELECT p.id AS id, ps.canonical_url AS url FROM postings p JOIN posting_sources ps ON ps.posting_id = p.id WHERE p.queue_state = 'pending'");
const boards = new Map<string, { ref: BoardRef; postings: { id: number; url: string; jobId: string }[] }>();
let unsupported = 0;
const singles: { id: number; url: string; probe: Probe }[] = [];
for (const r of rows) {
  const ref = r.url ? boardRefOf(r.url) : null;
  if (!ref) {
    const probe = r.url ? probeOf(r.url) : null;
    if (probe) singles.push({ ...r, probe });
    else unsupported++;
    continue;
  }
  const key = boardApiUrl(ref);
  (boards.get(key) ?? boards.set(key, { ref, postings: [] }).get(key)!).postings.push({ id: r.id, url: r.url, jobId: ref.jobId });
}

const closed: { id: number; url: string; api: string; code?: string }[] = [];
const confirmed = new Set<number>();
let undetermined = 0;
const failures: Record<string, number> = {};
const queue = [...boards];
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  for (let next = queue.shift(); next; next = queue.shift()) {
    const [api, { ref, postings }] = next;
    let ids: Set<string> | null = null;
    let why = "empty_or_unexpected";
    try {
      let res = await fetch(api, { signal: AbortSignal.timeout(15_000) });
      if (res.status === 429) {
        await new Promise((done) => setTimeout(done, 5_000));
        res = await fetch(api, { signal: AbortSignal.timeout(15_000) });
      }
      if (res.ok) ids = listedIds(ref.ats, await res.json());
      else why = `http_${res.status}`;
    } catch (e) {
      why = (e as Error).name;
    }
    if (!ids) {
      undetermined += postings.length;
      failures[why] = (failures[why] ?? 0) + 1;
      continue;
    }
    for (const p of postings) {
      if (ids.has(p.jobId)) confirmed.add(p.id);
      else closed.push({ id: p.id, url: p.url, api });
    }
  }
}));

singles.sort(() => Math.random() - 0.5);
const deferred = singles.splice(SINGLES_PER_RUN).length;
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  for (let next = singles.shift(); next; next = singles.shift()) {
    const result = await probePosting(next.probe);
    if (result === "live") confirmed.add(next.id);
    else if (result === "undetermined") undetermined++;
    else closed.push({ id: next.id, url: next.url, api: next.probe.apiUrl, code: "posting_gone" });
  }
}));

const gone = new Set(closed.map((c) => c.id));
if (idsFile) writeFileSync(idsFile, JSON.stringify(closed, null, 1));
if (apply) {
  for (const c of closed) {
    await expirePosting(db, c.id, { code: c.code ?? "board_absent", reason: c.code ? "the posting endpoint answers gone" : "absent from the ATS board's public job list", evidence: { api: c.api } });
  }
}
console.log(JSON.stringify({ apply, pending: rows.length, boards: boards.size, closed: closed.length, live: confirmed.size, undetermined, unsupported, deferred, failures }));
process.exit(0);
