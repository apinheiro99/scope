#!/usr/bin/env node
/**
 * Read-only summary of the onboarding pool decision trace (PO audit). Folds `trace.*` events into per-hour buckets (local
 * wall-clock hour as written in the log line) plus totals, so a day can be judged from one small JSON instead of
 * grepping 60 MB.
 *
 * Usage: node scripts/onboarding-summarize.ts [--date YYYY-MM-DD | --from YYYY-MM-DD --to YYYY-MM-DD] [--json] [--dir <logs>]
 * Sources: logs/onboarding-trace-<date>.jsonl, falling back to logs/onboarding-orchestrator-<date>.jsonl for days written
 * before the trace had its own file. Never writes anything.
 */
import { createReadStream, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import path from "node:path";
import { resolveLogDir } from "../src/logger.ts";

type Bucket = {
  hour: string; passes_started: number; passes_ended: number; dequeued: Record<string, number>; dispositions: Record<string, number>;
  executed_postings: number; paced_yields: number; idle_seconds_by_reason: Record<string, number>; busy_seconds: Record<string, number>;
  utilisation_samples: number[]; execution_refreshed: number; errors: number; execution_zero_passes: number; max_queue_execution: number; max_execution_demand: number;
};
const blank = (hour: string): Bucket => ({ hour, passes_started: 0, passes_ended: 0, dequeued: {}, dispositions: {}, executed_postings: 0, paced_yields: 0,
  idle_seconds_by_reason: {}, busy_seconds: {}, utilisation_samples: [], execution_refreshed: 0, errors: 0, execution_zero_passes: 0, max_queue_execution: 0, max_execution_demand: 0 });
const add = (o: Record<string, number>, k: string, v: number) => { o[k] = (o[k] ?? 0) + v; };

export async function summarizeFile(file: string, buckets: Map<string, Bucket>, gaps: { truncated: number; lines: number; trace: number }): Promise<void> {
  const rl = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of rl) {
    gaps.lines++;
    let e: { ts?: string; event?: string; metadata?: Record<string, any> };
    try { e = JSON.parse(line); } catch { continue; }
    if (e.event === "log.truncated") { gaps.truncated++; continue; }
    if (!e.event?.startsWith("trace.") || !e.ts) continue;
    gaps.trace++;
    const hour = e.ts.slice(0, 13);
    const b = buckets.get(hour) ?? blank(hour);
    buckets.set(hour, b);
    const m = e.metadata ?? {};
    switch (e.event) {
      case "trace.pass.start": b.passes_started++; if (m.executionZeroReason) b.execution_zero_passes++; b.max_queue_execution = Math.max(b.max_queue_execution, m.queued?.executionPostings ?? 0); break;
      case "trace.pass.end": b.passes_ended++; break;
      case "trace.item.dequeued": add(b.dequeued, m.maintenance ? "maintenance" : m.group ?? "unknown", 1); break;
      case "trace.item.result":
        add(b.dispositions, String(m.disposition), 1);
        if (String(m.detail ?? "").startsWith("paced:")) b.paced_yields++;
        if (m.disposition === "executed" && Array.isArray(m.postingIds)) b.executed_postings += m.postingIds.length;
        if (m.disposition === "error") b.errors++;
        break;
      case "trace.execution.refreshed": b.execution_refreshed += Number(m.added ?? 0); break;
      case "trace.interval.summary": {
        for (const [k, v] of Object.entries(m.occupancy?.idleSeconds ?? {})) add(b.idle_seconds_by_reason, k, Number(v));
        for (const [k, v] of Object.entries(m.occupancy?.busySeconds ?? {})) add(b.busy_seconds, k, Number(v));
        if (typeof m.occupancy?.utilisation === "number") b.utilisation_samples.push(m.occupancy.utilisation);
        b.max_execution_demand = Math.max(b.max_execution_demand, Number(m.gauges?.executionDemand ?? 0));
        break;
      }
      default: break;
    }
  }
}

export function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = new Date(`${from}T12:00:00Z`); d <= new Date(`${to}T12:00:00Z`); d = new Date(d.getTime() + 86_400_000)) out.push(d.toISOString().slice(0, 10));
  return out;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const arg = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const dir = arg("--dir") ?? resolveLogDir();
  const date = arg("--date");
  const from = arg("--from") ?? date ?? new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const to = arg("--to") ?? date ?? from;
  const buckets = new Map<string, Bucket>();
  const gaps = { truncated: 0, lines: 0, trace: 0 };
  const files: string[] = [];
  for (const day of daysBetween(from, to)) {
    const t = path.join(dir, `onboarding-trace-${day}.jsonl`);
    const legacy = path.join(dir, `onboarding-orchestrator-${day}.jsonl`);
    for (const f of [t, legacy]) if (existsSync(f)) { files.push(f); await summarizeFile(f, buckets, gaps); }
  }
  const hours = [...buckets.values()].sort((a, b) => a.hour.localeCompare(b.hour)).map((b) => ({
    ...b, utilisation: b.utilisation_samples.length ? Math.round((b.utilisation_samples.reduce((x, y) => x + y, 0) / b.utilisation_samples.length) * 100) / 100 : null, utilisation_samples: undefined,
  }));
  const totals: Record<string, number> = {};
  for (const h of hours) for (const [k, v] of Object.entries(h)) if (typeof v === "number") add(totals, k, v);
  const out = { range: { from, to }, files: files.map((f) => path.basename(f)), lines: gaps.lines, trace_events: gaps.trace,
    truncated_markers: gaps.truncated, note: gaps.truncated ? "log day-file cap was hit: events after the marker are missing" : null, hours, totals };
  console.log(argv.includes("--json") || !process.stdout.isTTY ? JSON.stringify(out) : JSON.stringify(out, null, 1));
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); });
