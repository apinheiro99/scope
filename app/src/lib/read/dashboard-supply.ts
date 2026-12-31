// lib/read/dashboard-supply.ts — Story #880 / Task #881: the Dashboard's tracker-side counters, owned by the backend.
// awaitingDecision / appliedPipeline come from the applications table; followUpsDue from the followup-cadence calculator (the
// same one the CLI uses, never reimplemented); freshMatches counts the offers of discovery/whats-new.ts, the
// same list Today shows. All read-only; null = "could not be read", never 0.
import { execFile } from "node:child_process";
import path from "node:path";

const APP_ROOT = path.resolve(import.meta.dirname, "../../..");
const FOLLOWUP_TIMEOUT_MS = 12_000;

export type DashboardSupply = {
  awaitingDecision: number;
  appliedPipeline: number;
  followUpsDue: number | null;
  freshMatches: number | null;
};

export function countApplications(items: { status: string }[]): { awaitingDecision: number; appliedPipeline: number } {
  return {
    awaitingDecision: items.filter((a) => /^evaluat/i.test(a.status)).length,
    appliedPipeline: items.filter((a) => /^(applied|in process|interview)/i.test(a.status)).length,
  };
}

/** Overdue follow-ups from the cadence calculator's own verdict; null when it cannot be run or parsed. */
export function readFollowUpsDue(): Promise<number | null> {
  return new Promise((resolve) => {
    execFile("node", [path.join(APP_ROOT, "src/followup/cadence.ts"), "--json"], { cwd: APP_ROOT, timeout: FOLLOWUP_TIMEOUT_MS }, (_e, out) => {
      try {
        const j = JSON.parse(out.slice(out.indexOf("{")));
        const entries = Array.isArray(j.entries) ? j.entries : [];
        resolve(typeof j.metadata?.overdue === "number" ? j.metadata.overdue : entries.length);
      } catch {
        resolve(null);
      }
    });
  });
}

import type { DbDriver } from "../../db/driver.ts";
import { listApplicationsAsync } from "./applications.ts";
import { FRESH_DAYS, readWhatsNew } from "../../discovery/whats-new.ts";

export async function readDashboardSupplyAsync(db: DbDriver, nowMs: number): Promise<DashboardSupply> {
  // The cadence calculator is a child process: it starts first so the database reads do not wait for it.
  const followUps = readFollowUpsDue();
  const items = await listApplicationsAsync(db);
  let freshMatches: number | null = null;
  try { freshMatches = (await readWhatsNew(db, FRESH_DAYS, items.map((a) => a.company), nowMs)).count; } catch { freshMatches = null; }
  return { ...countApplications(items), followUpsDue: await followUps, freshMatches };
}
