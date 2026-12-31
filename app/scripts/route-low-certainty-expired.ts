// scripts/route-low-certainty-expired.ts — send Expired rows that rest only on page text (< 95) back to held/onboarding.
//   node scripts/route-low-certainty-expired.ts [--db FILE]            dry run (default): counts and ids
//   --include-proven: ONE-TIME legacy reconciliation, every Expired row re-decided by the engine (reason expired_legacy_reconcile).
//   node scripts/route-low-certainty-expired.ts [--db FILE] --apply    holds them (reason expired_low_certainty); deletes nothing
import path from "node:path";
import { DbDriver, runtimeDatabaseTarget } from "../src/db/driver.ts";
import { routeLowCertaintyExpired } from "../src/retrieval-send-to-onboarding.ts";

const argv = process.argv.slice(2);
const arg = (n: string, d: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1]! : d; };
const db = new DbDriver(runtimeDatabaseTarget());
try {
  const out = await routeLowCertaintyExpired(db, { dryRun: !argv.includes("--apply"), ...(argv.includes("--include-proven") ? { includeProven: true, reason: "expired_legacy_reconcile" } : {}) });
  console.log(JSON.stringify({ applied: argv.includes("--apply"), routed: out.routed.length, keptExpired: out.kept, ids: out.routed.slice(0, 20) }));
} finally { await db.close(); }
