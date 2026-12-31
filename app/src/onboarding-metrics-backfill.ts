// persistence-role: data-operation — one bounded, evidence-gated data change owned by this module and invoked by workflow code; no I/O
// src/onboarding-metrics-backfill.ts — optional, one-time, best-effort backfill of historical onboarding metrics from the
// diagnostic trace (Taiga SCOPE Task #729, Story #720). It never fabricates: it copies each `trace.interval.summary` window
// VERBATIM (its own start and length) into onboarding_metric_backfill, labelled source = trace_backfill, and reports how many
// truncation markers it met. It never writes into onboarding_metric_intervals/hourly, so a backfilled window can never be
// mistaken for collector coverage, and a window the trace lost is simply absent (unknown, never zero). Bounded and idempotent.
import { createReadStream, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import path from "node:path";
import type { DbDriver } from "./db/driver.ts";

export const MAX_BACKFILL_DAYS = 14;
export const MAX_BACKFILL_LINES_PER_FILE = 3_000_000;

export interface BackfillResult { files: string[]; linesRead: number; imported: number; alreadyPresent: number; truncatedMarkers: number; linesCapped: boolean }

export async function backfillFromTrace(db: DbDriver, logDir: string, days: string[], nowIso: string): Promise<BackfillResult> {
  if (days.length === 0 || days.length > MAX_BACKFILL_DAYS) throw new Error(`backfill covers 1..${MAX_BACKFILL_DAYS} days per run`);
  const out: BackfillResult = { files: [], linesRead: 0, imported: 0, alreadyPresent: 0, truncatedMarkers: 0, linesCapped: false };
  for (const day of days) {
    for (const name of [`onboarding-trace-${day}.jsonl`, `onboarding-orchestrator-${day}.jsonl`]) {
      const file = path.join(logDir, name);
      if (!existsSync(file)) continue;
      out.files.push(name);
      let n = 0;
      const rl = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
      for await (const line of rl) {
        if (++n > MAX_BACKFILL_LINES_PER_FILE) { out.linesCapped = true; rl.close(); break; }
        out.linesRead++;
        if (line.includes('"log.truncated"')) { out.truncatedMarkers++; continue; }
        if (!line.includes('"trace.interval.summary"')) continue; // cheap filter before parsing
        let e: { event?: string; metadata?: Record<string, any> };
        try { e = JSON.parse(line); } catch { continue; }
        const m = e.metadata;
        if (e.event !== "trace.interval.summary" || !m || typeof m.windowStart !== "string" || !Number.isFinite(Date.parse(m.windowStart)) || !(Number(m.windowSeconds) > 0)) continue;
        const counters = {
          kind: m.kind, capacity: m.capacity, busySeconds: m.occupancy?.busySeconds ?? null, idleSeconds: m.occupancy?.idleSeconds ?? null,
          dequeued: m.dequeued ?? null, dispositions: m.dispositions ?? null, pacedYields: m.pacedYields ?? null, postingsExecuted: m.postingsExecuted ?? null, errors: m.errors ?? null,
        };
        const before = (await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM onboarding_metric_backfill WHERE window_start_utc = ? AND window_seconds = ? AND source = 'trace_backfill'", [new Date(m.windowStart).toISOString(), Math.round(Number(m.windowSeconds))]))[0]!.n;
        if (before > 0) { out.alreadyPresent++; continue; }
        await db.query("INSERT INTO onboarding_metric_backfill (window_start_utc, window_seconds, source, counters, source_file, imported_at) VALUES (?,?, 'trace_backfill', ?,?,?)",
          [new Date(m.windowStart).toISOString(), Math.round(Number(m.windowSeconds)), JSON.stringify(counters), name, nowIso]);
        out.imported++;
      }
    }
  }
  return out;
}
