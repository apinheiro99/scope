// persistence-role: data-operation — one bounded, evidence-gated data change owned by this module and invoked by workflow code; no I/O
// src/onboarding-metrics-retention.ts — bounded retention, hourly rollups and the coverage-segment contract for the historical
// onboarding metrics (Taiga SCOPE Task #729, Story #720, Epic #715). Defaults 30 / 60 / 90 days; Story #731 makes them
// DB-configurable without changing these semantics. Only the metric tables are ever touched: GC never deletes pending
// operational state (postings, retries, claims, pacing).
import { readMaintenanceTick, recordMaintenanceTick } from "./onboarding-maintenance-tick-store.ts";
import type { DbDriver } from "./db/driver.ts";
import type { IntervalCounters } from "./onboarding-metrics-contract.ts";
import { rollupHours } from "./onboarding-metrics-rollup.ts";
import { readOnboardingObservabilitySettings } from "../lib/onboarding-observability-settings.ts";

export interface RetentionPolicy { detailedDays: number; hourlyDays: number; laneDays: number }
export const DEFAULT_RETENTION: RetentionPolicy = { detailedDays: 30, hourlyDays: 60, laneDays: 90 };
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** v1 validation: 1 <= detailedDays <= hourlyDays <= laneDays <= 365, integers. Returns the first violation or null. */
export function validateRetention(p: RetentionPolicy): string | null {
  const ints = [p.detailedDays, p.hourlyDays, p.laneDays];
  if (!ints.every((n) => Number.isInteger(n))) return "retention days must be integers";
  if (p.detailedDays < 1) return "detailedDays must be >= 1";
  if (p.detailedDays > p.hourlyDays) return "detailedDays must be <= hourlyDays";
  if (p.hourlyDays > p.laneDays) return "hourlyDays must be <= laneDays";
  if (p.laneDays > 365) return "laneDays must be <= 365";
  return null;
}



type Span = [number, number];

export { rollupHours };

/** Deletes metric rows past their tier: detailed past detailedDays, global hourly past hourlyDays, lane tier past laneDays. */
export async function gcMetrics(db: DbDriver, nowIso: string, policy: RetentionPolicy = DEFAULT_RETENTION): Promise<{ intervals: number; hourly: number; laneHourly: number }> {
  const bad = validateRetention(policy);
  if (bad) throw new Error(`invalid retention policy: ${bad}`);
  // A row is deleted only when its WHOLE window is outside retention (window end <= cutoff): the same boundary coverageSegments clips at,
  // so GC never removes time that is still retained (an hour straddling the cutoff keeps its still-retained part).
  const cut = (days: number) => Date.parse(nowIso) - days * DAY_MS;
  const iso = (ms: number) => new Date(ms).toISOString();
  const hourStartLimit = (days: number) => iso(cut(days) - HOUR_MS); // hour_start <= cutoff - 1h  <=>  hour_end <= cutoff
  const count = async (sql: string, p: string) => (await db.query<{ n: number }>(sql.replace("DELETE FROM", "SELECT COUNT(*) AS n FROM"), [p]))[0]!.n;
  const out = {
    intervals: await count("DELETE FROM onboarding_metric_intervals WHERE bucket_end_utc <= ?", iso(cut(policy.detailedDays))),
    hourly: await count("DELETE FROM onboarding_metric_hourly WHERE hour_start_utc <= ?", hourStartLimit(policy.hourlyDays)),
    laneHourly: await count("DELETE FROM onboarding_metric_lane_hourly WHERE hour_start_utc <= ?", hourStartLimit(policy.laneDays)),
  };
  await db.query("DELETE FROM onboarding_metric_intervals WHERE bucket_end_utc <= ?", [iso(cut(policy.detailedDays))]);
  await db.query("DELETE FROM onboarding_metric_hourly WHERE hour_start_utc <= ?", [hourStartLimit(policy.hourlyDays)]);
  await db.query("DELETE FROM onboarding_metric_lane_hourly WHERE hour_start_utc <= ?", [hourStartLimit(policy.laneDays)]);
  await db.query("DELETE FROM onboarding_metric_lane_hour_coverage WHERE hour_start_utc <= ?", [hourStartLimit(policy.laneDays)]); // same tier as the lane rollups
  return out;
}

/**
 * The order matters: roll up first so nothing is deleted before its hour has been summarized. The outcome (or the error) is
 * recorded in onboarding_maintenance_ticks lane `metrics-retention`, the canonical last-run/last-error source, then rethrown so the
 * caller can also log it: a maintenance failure is never invisible.
 */
export async function maintainMetrics(db: DbDriver, nowIso: string, policy: RetentionPolicy = DEFAULT_RETENTION): Promise<{ hoursRolled: number; deleted: { intervals: number; hourly: number; laneHourly: number } }> {
  try {
    const hoursRolled = await rollupHours(db, nowIso);
    const deleted = await gcMetrics(db, nowIso, policy);
    // a marked backfill window is deleted only when it ENDS before the detailed cutoff (a window crossing the boundary is kept whole)
    const cutoffMs = Date.parse(nowIso) - policy.detailedDays * DAY_MS;
    const backfill = await db.query<{ window_start_utc: string; window_seconds: number; source: string }>(
      "SELECT window_start_utc, window_seconds, source FROM onboarding_metric_backfill",
    );
    for (const row of backfill) {
      if (Date.parse(row.window_start_utc) + Number(row.window_seconds) * 1000 > cutoffMs) continue;
      await db.exec(
        "DELETE FROM onboarding_metric_backfill WHERE window_start_utc = ? AND window_seconds = ? AND source = ?",
        [row.window_start_utc, Number(row.window_seconds), row.source],
      );
    }
    const result = { hoursRolled, deleted };
    await recordTick(db, nowIso, JSON.stringify(result), null);
    return result;
  } catch (err) {
    await recordTick(db, nowIso, null, err instanceof Error ? err.message : String(err)).catch(() => undefined);
    throw err;
  }
}

/** The configured retention (Task #738): one read of the Task #732 block, mapping laneProviderDays -> laneDays. The defaults when nothing is stored or the block is invalid. */
export async function readRetentionPolicy(db: DbDriver): Promise<RetentionPolicy> {
  const { retention } = await readOnboardingObservabilitySettings(db);
  return { detailedDays: retention.detailedDays, hourlyDays: retention.hourlyDays, laneDays: retention.laneProviderDays };
}

/** Defaults: a successful run is due again after an hour, a failed one is retried after five minutes (never every 2-second pass). */
export const MAINTENANCE_INTERVAL_SECONDS = 3600;
export const MAINTENANCE_RETRY_SECONDS = 300;

/**
 * Due-based wrapper used by the orchestrator: the last run (success or failure) is persisted in onboarding_maintenance_ticks, so
 * a loop that passes every couple of seconds only pays for a SELECT until maintenance is actually due. A failure is retried on its
 * own shorter cadence and stays visible as last_error.
 */
export async function maintainMetricsIfDue(db: DbDriver, nowIso: string, policy: RetentionPolicy = DEFAULT_RETENTION, cfg: { intervalSeconds?: number; retrySeconds?: number } = {}): Promise<{ ran: boolean; result?: Awaited<ReturnType<typeof maintainMetrics>> }> {
  const tick = await readMaintenanceTick(db, "metrics-retention");
  if (tick) {
    const sinceS = (Date.parse(nowIso) - Date.parse(tick.last_run_at)) / 1000;
    const waitS = tick.last_error === null ? (cfg.intervalSeconds ?? MAINTENANCE_INTERVAL_SECONDS) : (cfg.retrySeconds ?? MAINTENANCE_RETRY_SECONDS);
    if (sinceS >= 0 && sinceS < waitS) return { ran: false };
  }
  return { ran: true, result: await maintainMetrics(db, nowIso, policy) };
}

async function recordTick(db: DbDriver, nowIso: string, result: string | null, error: string | null): Promise<void> {
  await recordMaintenanceTick(db, "metrics-retention", nowIso, result, error);
}

/** The contract vocabulary of Story #720; no other state is ever returned. */
export type SegmentState = "observed" | "gap" | "not_retained" | "no_matching_rows";
export interface CoverageSegment { fromUtc: string; toUtc: string; state: SegmentState; granularitySeconds: number | null; reason?: "lane_not_itemized" }

interface Piece { a: number; b: number; g: number }
/**
 * Boundary sweep over absolute [a,b] ms pieces: every elementary sub-range covered by at least one piece is emitted once, labelled
 * with the FINEST (minimum) granularity among the pieces covering it ("native" = finest retained resolution). Adjacent sub-ranges
 * merge only when they carry the same label, so a coarse-only remainder stays separate from the finer overlap.
 */
function unionPieces(pieces: Piece[]): Piece[] {
  const bounds = [...new Set(pieces.flatMap((p) => [p.a, p.b]))].sort((x, y) => x - y);
  const out: Piece[] = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const a = bounds[i]!, b = bounds[i + 1]!;
    const covering = pieces.filter((p) => p.a <= a && p.b >= b);
    if (covering.length === 0) continue;
    const g = Math.min(...covering.map((p) => p.g));
    const last = out[out.length - 1];
    if (last && last.b === a && last.g === g) last.b = b; else out.push({ a, b, g });
  }
  return out;
}
function subtract(pieces: Piece[], cut: Piece[]): Piece[] {
  let cur = pieces;
  for (const c of cut) cur = cur.flatMap((p) => (c.b <= p.a || c.a >= p.b ? [p] : [...(c.a > p.a ? [{ ...p, b: c.a }] : []), ...(c.b < p.b ? [{ ...p, a: c.b }] : [])]));
  return cur;
}

/**
 * Coverage of [from, to) for one slice, in the contract vocabulary observed | gap | not_retained | no_matching_rows.
 * Observed means the collector actually watched that time: detailed rows contribute their absolute covered spans, hourly rollups
 * their hour-relative spans, so a 100/300 bucket or a 300/3600 hour is split into observed + gap, never read as full. Rows of
 * different granularities are separate observation windows (a granularity change is not a gap); only genuinely overlapping
 * watched time is unioned. Global slice: detailed zone from intervals, hourly zone from global hourly rows, older not_retained.
 * Lane slice: positional coverage comes from the collector (a lane with no activity in watched time is observed, not absent),
 * the lane tier from onboarding_metric_lane_hour_coverage; where lanes were folded into the other bucket an exact lane without
 * an exact row is a gap with reason lane_not_itemized (unknown, never a known zero). A lane with no row anywhere in the retained
 * range is no_matching_rows. Adjacent segments of equal state/granularity/reason are merged.
 */
export async function coverageSegments(
  db: DbDriver, fromIso: string, toIso: string, nowIso: string,
  opts: { policy?: RetentionPolicy; lane?: string } = {},
): Promise<CoverageSegment[]> {
  const policy = opts.policy ?? DEFAULT_RETENTION;
  const now = Date.parse(nowIso);
  const detailedFrom = now - policy.detailedDays * DAY_MS;
  const hourlyFrom = now - policy.hourlyDays * DAY_MS;
  const laneFrom = now - policy.laneDays * DAY_MS;
  const from = Date.parse(fromIso), to = Date.parse(toIso);
  const lane = opts.lane;

  const detObserved: Piece[] = [], detNotItemized: Piece[] = [];
  let laneSeenDetailed = false;
  for (const r of await db.query<{ bucket_start_utc: string; window_seconds: number; effective_granularity: number; covered_seconds: number; covered_spans: string | null; counters: string | null; coverage: string }>(
    "SELECT bucket_start_utc, window_seconds, effective_granularity, covered_seconds, covered_spans, counters, coverage FROM onboarding_metric_intervals WHERE bucket_end_utc > ? AND bucket_start_utc < ?", [fromIso, toIso])) {
    if (r.coverage === "gap" || r.counters === null) continue; // an explicit gap row observes nothing
    const start = Date.parse(r.bucket_start_utc);
    const spans: Span[] | null = r.covered_spans ? (JSON.parse(r.covered_spans) as Span[]) : r.covered_seconds >= r.window_seconds ? [[0, r.window_seconds]] : null; // position unknown: nothing claimed
    if (!spans) continue;
    const c = JSON.parse(r.counters) as IntervalCounters;
    const mine = spans.map(([x, y]) => ({ a: start + x * 1000, b: start + y * 1000, g: r.effective_granularity }));
    if (lane !== undefined && c.byLane?.[lane]) laneSeenDetailed = true;
    detObserved.push(...mine);
    if (lane !== undefined && c.laneOverflow && !c.byLane?.[lane]) detNotItemized.push(...mine);
  }
  const hourObserved: Piece[] = [], hourNotItemized: Piece[] = [];
  let laneSeenHourly = false;
  const fromHour = new Date(Math.floor(from / HOUR_MS) * HOUR_MS).toISOString();
  if (lane === undefined) {
    for (const r of await db.query<{ hour_start_utc: string; covered_seconds: number; covered_spans: string | null }>("SELECT hour_start_utc, covered_seconds, covered_spans FROM onboarding_metric_hourly WHERE hour_start_utc >= ? AND hour_start_utc < ?", [fromHour, toIso])) {
      const start = Date.parse(r.hour_start_utc);
      const spans: Span[] | null = r.covered_spans ? (JSON.parse(r.covered_spans) as Span[]) : r.covered_seconds >= 3600 ? [[0, 3600]] : null;
      if (spans) hourObserved.push(...spans.map(([x, y]) => ({ a: start + x * 1000, b: start + y * 1000, g: 3600 })));
    }
  } else {
    const laneRows = await db.query<{ hour_start_utc: string; itemized_spans: string | null }>("SELECT hour_start_utc, itemized_spans FROM onboarding_metric_lane_hourly WHERE lane = ? AND hour_start_utc >= ? AND hour_start_utc < ?", [lane, fromHour, toIso]);
    const itemizedByHour = new Map(laneRows.map((r) => [r.hour_start_utc, r.itemized_spans ? (JSON.parse(r.itemized_spans) as Span[]) : null]));
    laneSeenHourly = laneRows.length > 0;
    for (const r of await db.query<{ hour_start_utc: string; covered_spans: string; lane_overflow: number; overflow_spans: string | null }>("SELECT hour_start_utc, covered_spans, lane_overflow, overflow_spans FROM onboarding_metric_lane_hour_coverage WHERE hour_start_utc >= ? AND hour_start_utc < ?", [fromHour, toIso])) {
      const start = Date.parse(r.hour_start_utc);
      const toPieces = (sp: Span[]) => sp.map(([x, y]) => ({ a: start + x * 1000, b: start + y * 1000, g: 3600 }));
      const covered = JSON.parse(r.covered_spans) as Span[];
      hourObserved.push(...toPieces(covered));
      if (r.lane_overflow !== 1) continue;
      // Folded spans: where lanes were folded into the other bucket; unknown for THIS lane except where it was itemized itself.
      // Without per-span provenance (legacy row) the whole covered time is conservatively unknown.
      const overflow = r.overflow_spans ? (JSON.parse(r.overflow_spans) as Span[]) : covered;
      const mine = itemizedByHour.has(r.hour_start_utc) ? itemizedByHour.get(r.hour_start_utc) : null;
      hourNotItemized.push(...subtract(toPieces(overflow), mine ? toPieces(mine) : []));
    }
  }
  const noMatch = lane !== undefined && !laneSeenDetailed && !laneSeenHourly && detNotItemized.length === 0 && hourNotItemized.length === 0;

  const segs: CoverageSegment[] = [];
  const push = (a: number, b: number, state: SegmentState, g: number | null, reason?: "lane_not_itemized") => {
    if (b <= a) return;
    const last = segs[segs.length - 1];
    if (last && last.state === state && last.granularitySeconds === g && last.reason === reason && Date.parse(last.toUtc) === a) last.toUtc = new Date(b).toISOString();
    else segs.push({ fromUtc: new Date(a).toISOString(), toUtc: new Date(b).toISOString(), state, granularitySeconds: g, ...(reason ? { reason } : {}) });
  };
  const sweep = (zs: number, ze: number, observedP: Piece[], notItemizedP: Piece[], fallbackG: number | null) => {
    if (ze <= zs) return;
    if (noMatch) { push(zs, ze, "no_matching_rows", null); return; }
    const clipP = (ps: Piece[]) => ps.map((p) => ({ ...p, a: Math.max(p.a, zs), b: Math.min(p.b, ze) })).filter((p) => p.b > p.a);
    const notItem = unionPieces(clipP(notItemizedP));
    const obs = subtract(unionPieces(clipP(observedP)), notItem);
    const events: Array<{ a: number; b: number; state: SegmentState; g: number; reason?: "lane_not_itemized" }> = [
      ...obs.map((p) => ({ a: p.a, b: p.b, state: "observed" as const, g: p.g })),
      ...notItem.map((p) => ({ a: p.a, b: p.b, state: "gap" as const, g: p.g, reason: "lane_not_itemized" as const })),
    ].sort((x, y) => x.a - y.a);
    let cursor = zs;
    for (const e of events) {
      if (e.a > cursor) push(cursor, e.a, "gap", fallbackG);
      push(Math.max(e.a, cursor), e.b, e.state, e.g, e.reason);
      cursor = Math.max(cursor, e.b);
    }
    push(cursor, ze, "gap", fallbackG);
  };
  const clip = (a: number, b: number) => [Math.max(from, a), Math.min(to, b)] as const;
  let [zs, ze] = clip(-Infinity, laneFrom); if (ze > zs) push(zs, ze, "not_retained", null);
  [zs, ze] = clip(laneFrom, hourlyFrom); if (ze > zs) { if (lane === undefined) push(zs, ze, "not_retained", null); else sweep(zs, ze, hourObserved, hourNotItemized, 3600); }
  [zs, ze] = clip(hourlyFrom, detailedFrom); sweep(zs, ze, hourObserved, hourNotItemized, 3600);
  [zs, ze] = clip(detailedFrom, Infinity); sweep(zs, ze, detObserved, detNotItemized, null); // no row, no authoritative window: a missing detailed interval never claims a resolution
  return segs;
}

/**
 * The marked trace backfill windows overlapping [from, to), each verbatim with its source label. Deliberately NOT part of
 * coverageSegments: backfilled windows are partial by nature and are never collector coverage. The API/MCP stories (#717/#718)
 * expose this read model so the label travels with the data.
 */
export async function backfillWindows(db: DbDriver, fromIso: string, toIso: string): Promise<Array<{ windowStartUtc: string; windowSeconds: number; source: "trace_backfill"; counters: unknown }>> {
  const rows = await db.query<{ window_start_utc: string; window_seconds: number; counters: string }>(
    "SELECT window_start_utc, window_seconds, counters FROM onboarding_metric_backfill WHERE window_start_utc < ? ORDER BY window_start_utc", [toIso]);
  return rows.filter((r) => Date.parse(r.window_start_utc) + r.window_seconds * 1000 > Date.parse(fromIso))
    .map((r) => ({ windowStartUtc: r.window_start_utc, windowSeconds: r.window_seconds, source: "trace_backfill" as const, counters: JSON.parse(r.counters) }));
}
