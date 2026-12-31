// Worker scheduling: no worker idles while startable work exists, and politeness is per host.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DbDriver } from "../src/db/driver.ts";
import { enrichPosting } from "../src/posting-enrichment.ts";
import { hostConcurrencyCeiling } from "../src/onboarding-host-slots.ts";
import { runPoolPass } from "../src/onboarding-pool.ts";
import { setOnboardingWorkerMaxima } from "../src/onboarding-worker-policy.ts";
import { recordAttempt } from "../src/retrieval-retry-store.ts";
import { setOnboardingState } from "./support/lane-state-fixture.ts";
import { fail, pass, results, rmSync } from "./helpers.mjs";

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), "scope-throughput-"));
const T0 = "2026-10-14T12:00:00.000Z";
const API_READ_MS = 40;
const POSTINGS = 60;
const SLOW_HOST = "jobs.lever.co";
const snapshot = { contentType: "text/plain", sourceMethod: "ats-api", payload: null, captureStatus: "success" as const };

async function addPosting(db: DbDriver, url: string): Promise<void> {
  const { postingId } = await enrichPosting(db, { origin: "ats", url, provider: "x", company: "Acme", title: url, snapshot });
  await db.query("UPDATE retrieval_retries SET next_retry_at = ?, attempt_count = 0 WHERE posting_id = ?", [T0, postingId!]);
}

try {
  const db = new DbDriver(join(dir, "throughput.db"));
  await setOnboardingWorkerMaxima(db, { execution: 2, discovery: 5, heavy: 5, retry: 2 }, T0);
  for (const provider of ["greenhouse-api", "ashby-api", "lever-api"]) await setOnboardingState(db, { provider }, "onboarded", { reason: "test" });
  for (let n = 1; n <= POSTINGS / 2; n++) {
    await addPosting(db, `https://boards.greenhouse.io/acme/jobs/${n}`);
    await addPosting(db, `https://jobs.ashbyhq.com/acme/${n}`);
  }
  for (let n = 1; n <= 6; n++) await addPosting(db, `https://jobs.lever.co/acme/${n}`);
  await db.exec("INSERT INTO provider_retry_capacity (provider, last_known_good, probe_concurrency, updated_at) VALUES ('boards.greenhouse.io', 8, 8, ?), ('jobs.ashbyhq.com', 8, 8, ?)", [T0, T0]);

  const running = new Map<string, number>();
  const peak = new Map<string, number>();
  let total = 0;
  let totalPeak = 0;
  let executed = 0;
  const started = performance.now();
  await runPoolPass({
    db, now: () => new Date(T0), log: () => undefined,
    execute: async ({ lanes, postingIds }) => {
      const host = lanes[0]!;
      running.set(host, (running.get(host) ?? 0) + 1);
      peak.set(host, Math.max(peak.get(host) ?? 0, running.get(host)!));
      totalPeak = Math.max(totalPeak, ++total);
      await new Promise((resolve) => setTimeout(resolve, host === SLOW_HOST ? API_READ_MS * 5 : API_READ_MS));
      await db.query("DELETE FROM retrieval_retries WHERE posting_id = ?", [postingIds[0]!]);
      running.set(host, running.get(host)! - 1);
      total--;
      executed++;
      return { attempted: 1, verified: 1 };
    },
  }, {});
  const elapsed = performance.now() - started;
  check(executed === POSTINGS + 6, `every posting is executed exactly once (${executed})`);
  check(totalPeak > 7, `workers of other classes help an API backlog (peak ${totalPeak}; Execution alone has 2)`);
  check(peak.get(SLOW_HOST)! <= 2, `an unknown host never sees more than its starting limit (peak ${peak.get(SLOW_HOST)})`);
  check([...peak].every(([host, n]) => n <= hostConcurrencyCeiling(host)), "no host exceeds its ceiling");
  console.log(`  ${executed} postings in ${Math.round(elapsed)} ms`);

  // A new site with several postings gets several Discovery cycles in the same pass.
  for (let n = 1; n <= 3; n++) await addPosting(db, `https://new-site.example.org/jobs/${n}`);
  // A slow refill started while the lane was still in flight must not be the last word: the released lane is offered again.
  const query = db.query.bind(db);
  db.query = (async (sql: string, params?: unknown[]) => {
    if (sql.includes("retry_exhausted = FALSE AND")) await new Promise((r) => setTimeout(r, 30));
    return query(sql, params as never);
  }) as typeof db.query;
  let discoveryCycles = 0;
  await runPoolPass({
    db, now: () => new Date(T0), log: () => undefined,
    execute: async ({ mode, postingIds }) => {
      if (mode === "discovery") discoveryCycles++;
      // What the retrieval worker records for an unreadable page: Discovery hands the posting to Heavy, Heavy settles it.
      await recordAttempt(db, postingIds[0]!, {
        status: mode === "discovery" ? "pending" : "unverifiable", failureClass: "unverifiable", reason: "no_job_page", retryExhausted: true, now: T0,
        ...(mode === "discovery" ? { nextRetryAt: T0 } : {}),
      });
      return { attempted: 1, verified: 0 };
    },
  }, {});
  check(discoveryCycles === 3, `each posting of a new site is tried once, in the same pass (${discoveryCycles})`);
  const left = await db.query("SELECT 1 FROM retrieval_retries WHERE provider = 'new-site.example.org' AND status = 'pending'");
  check(left.length === 0, "every posting of the new site is decided when the pass ends");

  // A lane whose step attempts nothing (claim refused, posting still due) is not re-run in a tight loop while other work runs.
  await addPosting(db, "https://stuck-site.example.org/jobs/1");
  await addPosting(db, "https://boards.greenhouse.io/acme/jobs/900");
  let refusedCycles = 0;
  await runPoolPass({
    db, now: () => new Date(), log: () => undefined,
    execute: async ({ mode, postingIds }) => {
      if (mode === "discovery") { refusedCycles++; return { attempted: 0, verified: 0 }; }
      await new Promise((resolve) => setTimeout(resolve, 600));
      await db.query("DELETE FROM retrieval_retries WHERE posting_id = ?", [postingIds[0]!]);
      return { attempted: 1, verified: 1 };
    },
  }, {});
  check(refusedCycles <= 2, `a lane that attempted nothing is held, not spun (${refusedCycles})`);
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
  if (results().failed) process.exitCode = 1;
}
