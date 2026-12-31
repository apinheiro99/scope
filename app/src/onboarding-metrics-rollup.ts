// persistence-role: data-operation — one bounded, evidence-gated data change owned by this module and invoked by workflow code; no I/O
// src/onboarding-metrics-rollup.ts — hourly rollup of the detailed onboarding metric intervals (Taiga SCOPE Task #729, Story #720).
// Split out of onboarding-metrics-retention.ts: it is the one writer of the hourly, lane-hourly and lane-coverage tables.
import type { DbDriver } from "./db/driver.ts";
import { configuredCapacity, type IntervalCounters, type IntervalGauges } from "./onboarding-metrics-contract.ts";

const HOUR_MS = 3_600_000;
type Span = [number, number];

export function unionSpans(spans: Span[]): Span[] {
  const out: Span[] = [];
  for (const [x, y] of [...spans].sort((p, q) => p[0] - q[0])) {
    const last = out[out.length - 1];
    if (last && x <= last[1]) last[1] = Math.max(last[1], y); else out.push([x, y]);
  }
  return out;
}
const clampSpans = (spans: Span[]): Span[] => spans.map(([x, y]) => [Math.max(0, Math.round(x)), Math.min(3600, Math.round(y))] as Span);
const spanSeconds = (spans: Span[]) => spans.reduce((n, [x, y]) => n + (y - x), 0);
const hourOf = (iso: string): string => new Date(Math.floor(Date.parse(iso) / HOUR_MS) * HOUR_MS).toISOString();
function sumNumbers(into: Record<string, number>, from: Record<string, number | undefined>): void {
  for (const [k, v] of Object.entries(from)) into[k] = (into[k] ?? 0) + (v ?? 0);
}

interface HourAgg {
  buckets: number; pool: number; spans: Span[]; sums: Record<string, Record<string, number>>;
  scalars: { postingsExecuted: number; pacedYields: number; errors: number; retrievalAttempts: number; retrievalVerified: number; retrievalRetried: number; retrievalExhausted: number; retrievalTerminal: number; retrievalUnclassified: number };
  legacySpans: Span[];
  laneOverflow: boolean; overflowSpans: Span[];
  lanes: Map<string, { results: number; errors: number; busySeconds: number; itemized: Span[]; retrieval: Record<"attempts" | "verified" | "retried" | "exhausted" | "terminal" | "unclassified", number>; retrievalLegacy: boolean }>;
  maxWritten: string;
}

/**
 * Rolls every CLOSED hour (before the current one) that is DIRTY into the global hourly row, the lane hourly rows and the lane-tier
 * hour coverage. Dirty is decided from durable evidence, never from an age heuristic: a committed write marks its hour (migration v52, same transaction),
 * and a closed hour with detailed rows but no hourly row is picked up as a safety net; the mark clears only if no newer write re-marked it. A dirty hour is recomputed
 * from ALL its detailed rows. Each hour is replaced in ONE transaction, so a failure leaves the previous complete hour intact and
 * the global and lane read models never disagree. A detailed row never crosses an hour (collector geometry, enforced on write).
 * Counters add up; covered time is the UNION of the rows' watched spans (stored hour-relative), so the rollup keeps WHERE in the
 * hour the collector looked. Rows of different granularities are all kept: different observation windows, not duplicates.
 * Idempotent. Returns the number of hours written.
 */
export async function rollupHours(db: DbDriver, nowIso: string): Promise<number> {
  const currentHour = hourOf(nowIso);
  // Dirty = durably marked by a committed write (any age), plus a safety net for closed hours that have detailed rows but no hourly
  // row at all (history from before the marks, or a lost mark). Derive the hour in TypeScript so this read stays backend-neutral.
  const marked = await db.query<{ h: string; seq: number }>("SELECT hour_start_utc AS h, seq FROM onboarding_metric_dirty_hours WHERE hour_start_utc < ? ORDER BY hour_start_utc", [currentHour]);
  const detailStarts = await db.query<{ bucket_start_utc: string }>(
    "SELECT bucket_start_utc FROM onboarding_metric_intervals WHERE coverage <> 'gap' AND counters IS NOT NULL AND bucket_start_utc < ?",
    [currentHour],
  );
  const rolled = new Set((await db.query<{ hour_start_utc: string }>("SELECT hour_start_utc FROM onboarding_metric_hourly WHERE hour_start_utc < ?", [currentHour])).map((r) => r.hour_start_utc));
  const unrolled = [...new Set(detailStarts.map((r) => hourOf(r.bucket_start_utc)))].filter((h) => !rolled.has(h));
  const seqOf = new Map<string, number>(marked.map((m) => [m.h, m.seq]));
  for (const h of unrolled) if (!seqOf.has(h)) seqOf.set(h, 0);
  const dirty = [...seqOf.entries()].sort((x, y) => x[0].localeCompare(y[0])).map(([h, seq]) => ({ h, seq }));
  let written = 0;
  for (const { h, seq } of dirty) {
    const hourMs = Date.parse(h);
    const rows = await db.query<{ bucket_start_utc: string; window_seconds: number; covered_seconds: number; covered_spans: string | null; counters: string; gauges: string; written_at: string }>(
      "SELECT bucket_start_utc, window_seconds, covered_seconds, covered_spans, counters, gauges, written_at FROM onboarding_metric_intervals WHERE coverage <> 'gap' AND counters IS NOT NULL AND bucket_start_utc >= ? AND bucket_start_utc < ? ORDER BY bucket_start_utc",
      [h, new Date(hourMs + HOUR_MS).toISOString()]);
    if (rows.length === 0) { await db.query("DELETE FROM onboarding_metric_dirty_hours WHERE hour_start_utc = ? AND seq <= ?", [h, seq]); continue; } // detail already GC'd: keep the rollup, just clear the mark
    const a: HourAgg = { buckets: 0, pool: 0, spans: [], sums: { dequeued: {}, busySeconds: {}, idleSeconds: {}, dispositions: {} }, scalars: { postingsExecuted: 0, pacedYields: 0, errors: 0, retrievalAttempts: 0, retrievalVerified: 0, retrievalRetried: 0, retrievalExhausted: 0, retrievalTerminal: 0, retrievalUnclassified: 0 }, legacySpans: [], laneOverflow: false, overflowSpans: [], lanes: new Map(), maxWritten: "" };
    for (const r of rows) {
      const c = JSON.parse(r.counters) as IntervalCounters;
      const offset = (Date.parse(r.bucket_start_utc) - hourMs) / 1000;
      // A row without stored spans is positional only when it is fully covered; a partly covered one claims no position at all.
      const spans: Span[] | null = r.covered_spans ? (JSON.parse(r.covered_spans) as Span[]) : r.covered_seconds >= r.window_seconds ? [[0, r.window_seconds]] : null;
      const rowSpans: Span[] = spans ? spans.map(([x, y]) => [offset + x, offset + y] as Span) : [];
      a.spans.push(...rowSpans);
      a.buckets++;
      a.pool = Math.max(a.pool, configuredCapacity(JSON.parse(r.gauges) as IntervalGauges));
      if (r.written_at > a.maxWritten) a.maxWritten = r.written_at;
      for (const k of ["dequeued", "busySeconds", "idleSeconds", "dispositions"] as const) sumNumbers(a.sums[k]!, c[k] as Record<string, number>);
      a.scalars.postingsExecuted += c.postingsExecuted; a.scalars.pacedYields += c.pacedYields; a.scalars.errors += c.errors;
      // A detailed row without the retrieval counters predates them: its hour's retrieval metrics are unknown (not zero), tracked positionally.
      if (c.retrievalAttempts === undefined) a.legacySpans.push(...rowSpans);
      a.scalars.retrievalAttempts += c.retrievalAttempts ?? 0; a.scalars.retrievalVerified += c.retrievalVerified ?? 0; a.scalars.retrievalUnclassified += c.retrievalUnclassified ?? 0;
      a.scalars.retrievalRetried += c.retrievalRetried ?? 0; a.scalars.retrievalExhausted += c.retrievalExhausted ?? 0; a.scalars.retrievalTerminal += c.retrievalTerminal ?? 0;
      if (c.laneOverflow) { a.laneOverflow = true; a.overflowSpans.push(...rowSpans); }
      for (const [lane, v] of Object.entries(c.byLane ?? {})) {
        const l = a.lanes.get(lane) ?? { results: 0, errors: 0, busySeconds: 0, itemized: [] as Span[], retrieval: { attempts: 0, verified: 0, retried: 0, exhausted: 0, terminal: 0, unclassified: 0 }, retrievalLegacy: false };
        l.results += v.results; l.errors += v.errors; l.busySeconds += v.busySeconds;
        if (v.attempts === undefined) l.retrievalLegacy = true;
        else { l.retrieval.attempts += v.attempts; l.retrieval.verified += v.verified ?? 0; l.retrieval.retried += v.retried ?? 0; l.retrieval.exhausted += v.exhausted ?? 0; l.retrieval.terminal += v.terminal ?? 0; l.retrieval.unclassified += v.unclassified ?? 0; }
        l.itemized.push(...rowSpans); // itemized during these spans; for OTHER_LANE that is exactly the folded spans it aggregates (it never names the folded lanes)
        a.lanes.set(lane, l);
      }
    }
    const spans = unionSpans(clampSpans(a.spans));
    const covered = spanSeconds(spans);
    const stamp = a.maxWritten > nowIso ? a.maxWritten : nowIso;
    const legacySeconds = spanSeconds(unionSpans(clampSpans(a.legacySpans)));
    const counters = { ...a.sums, ...a.scalars, ...(legacySeconds > 0 ? { retrievalUnknownSeconds: legacySeconds } : {}), ...(a.laneOverflow ? { laneOverflow: true } : {}) };
    await db.transaction(async (tx) => {
      await tx.query("DELETE FROM onboarding_metric_dirty_hours WHERE hour_start_utc = ? AND seq <= ?", [h, seq]); // cleared with the rewrite, unless a newer write re-marked it
      // full replacement of this hour: global row, lane-tier coverage and every lane row together, or nothing
      await tx.query("DELETE FROM onboarding_metric_lane_hourly WHERE hour_start_utc = ?", [h]);
      if (covered <= 0) { // nothing observed in that hour: the hour stays unknown
        await tx.query("DELETE FROM onboarding_metric_hourly WHERE hour_start_utc = ?", [h]);
        await tx.query("DELETE FROM onboarding_metric_lane_hour_coverage WHERE hour_start_utc = ?", [h]);
        return;
      }
      await tx.query(
        `INSERT INTO onboarding_metric_hourly (hour_start_utc, covered_seconds, source_buckets, pool_size_max, counters, covered_spans, written_at) VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(hour_start_utc) DO UPDATE SET covered_seconds = excluded.covered_seconds, source_buckets = excluded.source_buckets, pool_size_max = excluded.pool_size_max, counters = excluded.counters, covered_spans = excluded.covered_spans, written_at = excluded.written_at`,
        [h, covered, a.buckets, a.pool, JSON.stringify(counters), JSON.stringify(spans), stamp]);
      await tx.query(
        `INSERT INTO onboarding_metric_lane_hour_coverage (hour_start_utc, covered_seconds, covered_spans, lane_overflow, overflow_spans, written_at) VALUES (?,?,?,?,?,?)
         ON CONFLICT(hour_start_utc) DO UPDATE SET covered_seconds = excluded.covered_seconds, covered_spans = excluded.covered_spans, lane_overflow = excluded.lane_overflow, overflow_spans = excluded.overflow_spans, written_at = excluded.written_at`,
        [h, covered, JSON.stringify(spans), a.laneOverflow, JSON.stringify(unionSpans(clampSpans(a.overflowSpans))), stamp]);
      for (const [lane, l] of a.lanes) {
        await tx.query(
          `INSERT INTO onboarding_metric_lane_hourly (hour_start_utc, lane, results, errors, busy_seconds, itemized_spans, written_at,
             retrieval_attempts, retrieval_verified, retrieval_retried, retrieval_exhausted, retrieval_terminal, retrieval_unclassified) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [h, lane, l.results, l.errors, Math.round(l.busySeconds * 10) / 10, JSON.stringify(unionSpans(clampSpans(l.itemized))), stamp,
            // unknown (NULL) when the hour contains rows that predate the counters: a lane absent from such a row may still have attempted
            ...(legacySeconds > 0 || l.retrievalLegacy ? [null, null, null, null, null, null] : [l.retrieval.attempts, l.retrieval.verified, l.retrieval.retried, l.retrieval.exhausted, l.retrieval.terminal, l.retrieval.unclassified])]);
      }
    });
    written++;
  }
  return written;
}
