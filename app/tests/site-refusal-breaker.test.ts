// A site that keeps refusing automated reading leaves the queue with a reason; a site that answers does not.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DbDriver } from "../src/db/driver.ts";
import { ensureLane, getLane, SITE_REFUSES_ACCESS } from "../src/lane-strategy-catalog.ts";
import { reprobeBlocked } from "../src/onboarding-recovery.ts";
import { enrichPosting } from "../src/posting-enrichment.ts";
import type { LadderOutcome } from "../src/retrieval-ladder.ts";
import { getRetry } from "../src/retrieval-retry-store.ts";
import { runRetryCycle } from "../src/retrieval-retry-worker.ts";
import { REFUSALS_TO_OPEN, settleRefusedPostings } from "../src/site-refusal-breaker.ts";
import { fail, pass, results, rmSync } from "./helpers.mjs";

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), "scope-breaker-"));
const NOW = "2026-10-14T12:00:00.000Z";
const LATER = "2026-10-14T19:00:00.000Z";
const snapshot = { contentType: "text/plain", sourceMethod: "ats-api", payload: null, captureStatus: "success" as const };
const refused = { outcome: "blocked", accepted: false, stage: "http", reason: "http_403", retrievalUrl: "u", attempts: [] } as LadderOutcome;
const unreachable = { ...refused, outcome: "unavailable", reason: "request_failed" } as LadderOutcome;

try {
  const db = new DbDriver(join(dir, "breaker.db"));
  const add = async (host: string, n: number): Promise<number> => {
    const { postingId } = await enrichPosting(db, { origin: "ats", url: `https://${host}/jobs/${n}`, provider: "x", company: "Acme", title: `Engineer ${n}`, snapshot });
    await db.query("UPDATE retrieval_retries SET next_retry_at = ? WHERE posting_id = ?", [NOW, postingId!]);
    return postingId!;
  };
  const read = (postingId: number, host: string, outcome: LadderOutcome) =>
    runRetryCycle({ db, mode: "discovery", providers: [host], postingIds: [postingId], now: () => new Date(NOW), log: () => undefined, retrieve: async () => outcome });

  const WALL = "wall.example.org";
  const ids: number[] = [];
  for (let n = 1; n <= REFUSALS_TO_OPEN + 2; n++) ids.push(await add(WALL, n));
  await ensureLane(db, WALL, NOW);
  for (const id of ids.slice(0, REFUSALS_TO_OPEN - 1)) await read(id, WALL, refused);
  check((await getLane(db, WALL))?.lifecycle !== "blocked", "refusals below the limit keep the site open");
  await read(ids[REFUSALS_TO_OPEN - 1]!, WALL, refused);
  const lane = await getLane(db, WALL);
  check(lane?.lifecycle === "blocked" && lane.reason === SITE_REFUSES_ACCESS, "the refusal that reaches the limit blocks the site with its reason");
  const records = await Promise.all(ids.map((id) => getRetry(db, id)));
  check(records.every((r) => r?.status === "unverifiable" && r.reason === SITE_REFUSES_ACCESS), "queued postings leave the queue, untried ones included");
  check((await db.query("SELECT 1 FROM postings WHERE queue_state = 'pending'")).length === ids.length, "the postings themselves are kept");

  const late = await add(WALL, 99);
  await settleRefusedPostings(db, NOW);
  check((await getRetry(db, late))?.reason === SITE_REFUSES_ACCESS, "a posting that arrives later is decided without a request");

  const DOWN = "down.example.org";
  for (let n = 1; n <= REFUSALS_TO_OPEN + 1; n++) await read(await add(DOWN, n), DOWN, unreachable);
  check((await getLane(db, DOWN))?.lifecycle !== "blocked", "an outage is not a refusal");

  await reprobeBlocked(db, LATER, async () => true);
  check((await getLane(db, WALL))?.lifecycle === "discovery", "a site that answers the periodic probe is tried again");
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
  if (results().failed) process.exitCode = 1;
}
