// PostgreSQL scan-run persistence regression coverage.
import { pass, fail } from "./helpers.mjs";
import { DbDriver } from "../src/db/driver.ts";
import {
  appendScanRunAsync,
  listScanRunsAsync,
  appendHealthEventsAsync,
  loadHealthEventsAsync,
} from "../src/scan-run-store.ts";

const check = (ok: boolean, what: string, bad = what) => ok ? pass(what) : fail(bad);
const db = new DbDriver("test:scan-run-store");

try {
  await db.exec("TRUNCATE TABLE scan_runs, source_health_events RESTART IDENTITY");

  const cols = (await db.query<{ name: string }>(
    "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'scan_runs' ORDER BY ordinal_position",
  )).map((r) => r.name);
  for (const name of ["timestamp","status","companies","boards","found","new_added","errors"]) {
    check(cols.includes(name), `scan_runs exposes ${name}`);
  }

  await appendScanRunAsync(db, {
    timestamp: "2026-10-07T04:00:00.000Z",
    companies: 2, boards: 1, found: 7, filteredTitle: 1, filteredTier: 0,
    filteredLocation: 1, filteredPostingAge: 0, filteredSalary: 0,
    filteredContent: 0, filteredCooldown: 0, dupes: 2, newAdded: 3, errors: 0,
  });
  await appendScanRunAsync(db, {
    timestamp: "2026-10-07T10:00:00.000Z", status: "failed",
    companies: 1, boards: 0, found: 5, filteredTitle: 1, filteredTier: 0,
    filteredLocation: 0, filteredPostingAge: 0, filteredSalary: 0,
    filteredContent: 0, filteredCooldown: 0, dupes: 0, newAdded: 0, errors: 3,
    filteredBlacklist: 2, filteredVisa: 1, filteredPostedDate: 4,
    filteredCountryEligibility: 5,
  });
  const runs = await listScanRunsAsync(db);
  check(runs.length === 2, "scan runs round-trip in insertion order");
  check(runs[0].status === "completed" && runs[0].new_added === 3, "omitted run status defaults to completed");
  check(runs[1].status === "failed" && runs[1].filtered_country_eligibility === 5, "failed run keeps all counters");

  await appendHealthEventsAsync(db, [
    { timestamp: "2026-10-07T04:00:00.000Z", company: "acme", status: "reachable" },
    { timestamp: "2026-10-07T04:00:00.000Z", company: "globex", status: "slug_gone" },
  ]);
  const health = await loadHealthEventsAsync(db);
  check(health.length === 2 && health[0].company === "acme" && health[1].status === "slug_gone",
    "health events round-trip through PostgreSQL");

  let rolledBack = false;
  try {
    await appendHealthEventsAsync(db, [
      { timestamp: "2026-10-08T00:00:00.000Z", company: "ok-co", status: "reachable" },
      { timestamp: null as unknown as string, company: "bad-co", status: "reachable" },
    ]);
  } catch {
    rolledBack = true;
  }
  check(rolledBack && (await loadHealthEventsAsync(db)).length === 2,
    "a failing health-event batch rolls back atomically");
} finally {
  await db.close();
}
