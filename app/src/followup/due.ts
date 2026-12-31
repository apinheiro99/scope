// due.ts — the follow-ups that are due, as cadence.ts (the one calculator) reports them.
import { runScript } from "../lib/run-script.ts";

const TIMEOUT_MS = 12_000;
/** The short list keeps the overdue ones first, for a home card. */
const OVERDUE_CAP = 8;
const SHORT_LIST = 6;

type Entry = { urgency?: string; status?: string };

export async function readDueFollowups(full: boolean) {
  const run = await runScript("src/followup/cadence.ts", ["--json"], { timeoutMs: TIMEOUT_MS });
  const start = run.stdout.indexOf("{");
  if (start === -1) throw new Error(`cadence.ts exited ${run.exitCode}: ${run.stderr.trim()}`);
  const report = JSON.parse(run.stdout.slice(start)) as { metadata?: unknown; entries?: Entry[]; cadenceConfig?: unknown };
  const entries = report.entries ?? [];
  if (full) return { available: true, metadata: report.metadata ?? null, entries, cadenceConfig: report.cadenceConfig ?? null };
  const overdue = entries.filter((e) => /overdue|urgent/i.test(`${e.urgency ?? ""} ${e.status ?? ""}`)).slice(0, OVERDUE_CAP);
  return { available: true, metadata: report.metadata ?? null, entries: (overdue.length ? overdue : entries).slice(0, SHORT_LIST) };
}
