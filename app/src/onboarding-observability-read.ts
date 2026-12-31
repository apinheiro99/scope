// persistence-role: read-model — declared read contract over canonical tables; no writes outside its own derived rows, no I/O
// src/onboarding-observability-read.ts — bounded historical read models of the onboarding metrics (Taiga SCOPE Task #726, Story #717, Epic #715).
// READ-ONLY over the canonical persisted history (onboarding_metric_intervals / _hourly / _lane_hourly, onboarding_alert_*). It never scans the trace
// JSONL and never writes. Metric meaning comes from onboarding-metrics-contract.ts (slotUtilization / errorRate are reused, not re-derived) and
// positional coverage from coverageSegments (Story #720): observed | gap | not_retained | no_matching_rows. Missing evidence is null, never zero.
//
// Attribution rule (deterministic, same for every granularity): a row counts only when it lies fully inside [from, to); a row belongs to the
// bucket that contains its START. Per hour the finest retained source wins: detailed intervals if the hour has any, otherwise the hourly rollup
// (so overlapping representations never double count and hour/day totals equal the native totals).
import type { DbDriver } from "./db/driver.ts";
import {
  OTHER_LANE, WORK_GROUPS, errorRate, ratio, slotUtilization, configuredCapacity, type IntervalCounters, type IntervalGauges, type MetricInterval, type Ratio, type WorkGroup,
} from "./onboarding-metrics-contract.ts";
import { coverageSegments, readRetentionPolicy, type CoverageSegment } from "./onboarding-metrics-retention.ts";
import { ALERT_KEYS, readAlertState, type AlertKey, type AlertSeverity, type AlertState } from "./onboarding-alerts.ts";
import { addCalendarDays, systemDay, systemWallClockToInstant } from "./system-time.ts";
import { providerFamilyOf } from "./onboarding-strategy.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
export const GRANULARITIES = ["native", "hour", "day"] as const;
export type Granularity = (typeof GRANULARITIES)[number];
export const MAX_RANGE_DAYS = 366;
export const MAX_BUCKETS = 5000;
export const DEFAULT_LIMIT = 25;
export const MAX_LIMIT = 100;
export const GLOBAL_METRICS = ["dequeued", "busy_seconds", "postings_executed", "paced_yields", "errors", "retrieval_attempts", "retrieval_verified", "slot_utilization", "error_rate"] as const;
export const LANE_METRICS = ["results", "errors", "busy_seconds"] as const;
export type GlobalMetric = (typeof GLOBAL_METRICS)[number];

/** A malformed or out-of-bounds request: the route answers `status` with `reason`, never a 500. */
export class ObservabilityQueryError extends Error {
  readonly status = 400;
}
const bad = (m: string): never => { throw new ObservabilityQueryError(m); };

export interface RangeQuery { from?: unknown; to?: unknown; granularity?: unknown }
/** `nowIso` is the retention reference instant (injectable so tests pin it; the routes use the wall clock). */
export interface Range { fromIso: string; toIso: string; fromMs: number; toMs: number; granularity: Granularity; nowIso: string }

const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/;
function parseInstant(name: string, v: unknown): number {
  if (typeof v !== "string" || !ISO_Z.test(v)) bad(`${name} is required and must be a UTC ISO 8601 instant ending in Z`);
  const ms = Date.parse(v as string);
  if (!Number.isFinite(ms)) bad(`${name} is not a real instant`);
  return ms;
}
export function parseRange(q: RangeQuery, nowIso: string = new Date().toISOString()): Range {
  const fromMs = parseInstant("from", q.from), toMs = parseInstant("to", q.to);
  if (toMs <= fromMs) bad("to must be after from");
  if (toMs - fromMs > MAX_RANGE_DAYS * DAY_MS) bad(`the range may not exceed ${MAX_RANGE_DAYS} days`);
  const g = q.granularity === undefined || q.granularity === "" ? "native" : q.granularity;
  if (!(GRANULARITIES as readonly unknown[]).includes(g)) bad(`granularity must be one of ${GRANULARITIES.join(", ")}`);
  return { fromIso: new Date(fromMs).toISOString(), toIso: new Date(toMs).toISOString(), fromMs, toMs, granularity: g as Granularity, nowIso };
}
export function parseLimit(v: unknown): number {
  if (v === undefined || v === "") return DEFAULT_LIMIT;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) bad(`limit must be an integer 1..${MAX_LIMIT}`);
  return n;
}
const encodeCursor = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");
function decodeCursor<T>(v: unknown, check: (x: unknown) => x is T): T | null {
  if (v === undefined || v === "") return null;
  try {
    const x = JSON.parse(Buffer.from(String(v), "base64url").toString("utf8"));
    if (check(x)) return x;
  } catch { /* falls through */ }
  return bad("invalid cursor");
}

// ---- sources ---------------------------------------------------------------------------------------------------------------------------
interface Src { startMs: number; endMs: number; windowSeconds: number; coveredSeconds: number; granularity: number; kind: "interval" | "hourly"; counters: IntervalCounters; capacity: number | null; gauges: IntervalGauges | null; hour: string }
const iso = (ms: number) => new Date(ms).toISOString();
const hourStart = (ms: number) => Math.floor(ms / HOUR_MS) * HOUR_MS;

async function loadSources(db: DbDriver, r: Range): Promise<Src[]> {
  const det = await db.query<{ bucket_start_utc: string; bucket_end_utc: string; window_seconds: number; effective_granularity: number; covered_seconds: number; counters: string; gauges: string | null }>(
    `SELECT bucket_start_utc, bucket_end_utc, window_seconds, effective_granularity, covered_seconds, counters, gauges FROM onboarding_metric_intervals
      WHERE coverage <> 'gap' AND counters IS NOT NULL AND covered_seconds > 0 AND bucket_start_utc >= ? AND bucket_end_utc <= ? ORDER BY bucket_start_utc, effective_granularity`, [r.fromIso, r.toIso]);
  const out: Src[] = det.map((d) => ({ startMs: Date.parse(d.bucket_start_utc), endMs: Date.parse(d.bucket_end_utc), windowSeconds: d.window_seconds, coveredSeconds: d.covered_seconds, granularity: d.effective_granularity,
    kind: "interval", counters: JSON.parse(d.counters) as IntervalCounters, capacity: d.gauges ? configuredCapacity(JSON.parse(d.gauges) as IntervalGauges) : null, gauges: d.gauges ? JSON.parse(d.gauges) as IntervalGauges : null, hour: iso(hourStart(Date.parse(d.bucket_start_utc))) }));
  const detailedHours = new Set(out.map((s) => s.hour));
  const hrs = await db.query<{ hour_start_utc: string; covered_seconds: number; counters: string }>(
    "SELECT hour_start_utc, covered_seconds, counters FROM onboarding_metric_hourly WHERE hour_start_utc >= ? AND hour_start_utc <= ? ORDER BY hour_start_utc", [r.fromIso, iso(r.toMs - HOUR_MS)]);
  for (const h of hrs) {
    if (detailedHours.has(h.hour_start_utc)) continue;
    const s = Date.parse(h.hour_start_utc);
    out.push({ startMs: s, endMs: s + HOUR_MS, windowSeconds: 3600, coveredSeconds: h.covered_seconds, granularity: 3600, kind: "hourly", counters: JSON.parse(h.counters) as IntervalCounters, capacity: null, gauges: null, hour: h.hour_start_utc });
  }
  return out.sort((a, b) => a.startMs - b.startMs || a.granularity - b.granularity);
}

// ---- buckets ---------------------------------------------------------------------------------------------------------------------------
interface Bucket { startMs: number; endMs: number; srcs: Src[] }
function buildBuckets(r: Range, srcs: Src[]): Bucket[] {
  const edges: Array<[number, number]> = [];
  if (r.granularity === "native") {
    const seen = new Set<string>();
    for (const s of srcs) { const k = `${s.startMs}|${s.endMs}`; if (!seen.has(k)) { seen.add(k); edges.push([s.startMs, s.endMs]); } }
  } else if (r.granularity === "hour") {
    for (let t = hourStart(r.fromMs); t < r.toMs; t += HOUR_MS) edges.push([Math.max(t, r.fromMs), Math.min(t + HOUR_MS, r.toMs)]);
  } else {
    // Day boundaries are the persisted system timezone's local midnights, so a DST day is 23 or 25 hours long.
    let day = systemDay(r.fromMs);
    for (let guard = 0; guard < MAX_RANGE_DAYS + 3; guard++) {
      const s = systemWallClockToInstant(day, 0, 0);
      const next = addCalendarDays(day, 1)!;
      const e = systemWallClockToInstant(next, 0, 0);
      if (s >= r.toMs) break;
      if (e > r.fromMs) edges.push([Math.max(s, r.fromMs), Math.min(e, r.toMs)]);
      day = next;
    }
  }
  if (edges.length > MAX_BUCKETS) bad(`the request needs ${edges.length} buckets (max ${MAX_BUCKETS}); use a coarser granularity or a shorter range`);
  const buckets: Bucket[] = edges.map(([startMs, endMs]) => ({ startMs, endMs, srcs: [] }));
  let i = 0;
  for (const s of srcs) {
    while (i < buckets.length - 1 && s.startMs >= buckets[i]!.endMs) i++;
    const b = buckets[i];
    if (b && s.startMs >= b.startMs && s.startMs < b.endMs) b.srcs.push(s);
  }
  return buckets;
}

function clipSegments(segs: CoverageSegment[], a: number, b: number): CoverageSegment[] {
  const out: CoverageSegment[] = [];
  for (const s of segs) {
    const x = Math.max(Date.parse(s.fromUtc), a), y = Math.min(Date.parse(s.toUtc), b);
    if (y > x) out.push({ ...s, fromUtc: iso(x), toUtc: iso(y) });
  }
  return out;
}
const observedSeconds = (segs: CoverageSegment[]) => Math.round(segs.filter((s) => s.state === "observed").reduce((n, s) => n + (Date.parse(s.toUtc) - Date.parse(s.fromUtc)) / 1000, 0));

// ---- metrics ---------------------------------------------------------------------------------------------------------------------------
const sumGroup = (c: IntervalCounters, field: "dequeued" | "busySeconds", group?: WorkGroup) => (group ? (c[field][group] ?? 0) : WORK_GROUPS.reduce((n, g) => n + (c[field][g] ?? 0), 0));
function toIntervals(srcs: Src[]): MetricInterval[] {
  return srcs.map((s) => ({ schemaVersion: 1, bucketStartUtc: iso(s.startMs), bucketEndUtc: iso(s.endMs), windowSeconds: s.windowSeconds, effectiveGranularity: s.granularity, source: "pool_collector", coverage: s.coveredSeconds >= s.windowSeconds ? "observed" : "partial",
    coveredSeconds: s.coveredSeconds, gapReason: null, counters: s.counters, gauges: s.gauges }));
}
export interface MetricValue { value: number | null; unit: string; numerator?: number; denominator?: number; unavailable?: string }
function ratioValue(rt: Ratio, unit: string, unavailable?: string | null): MetricValue {
  return unavailable ? { value: null, unit, unavailable } : { value: rt.value, unit, numerator: rt.numerator, denominator: rt.denominator, ...(rt.value === null ? { unavailable: "no_denominator" } : {}) };
}
function globalMetric(metric: GlobalMetric, group: WorkGroup | undefined, srcs: Src[], observed: number): MetricValue {
  const c = srcs.map((s) => s.counters);
  const add = (f: (x: IntervalCounters) => number, unit: string): MetricValue => ({ value: observed > 0 ? c.reduce((n, x) => n + f(x), 0) : null, unit, ...(observed > 0 ? {} : { unavailable: "not_observed" }) });
  switch (metric) {
    case "dequeued": return add((x) => sumGroup(x, "dequeued", group), "items");
    case "busy_seconds": return add((x) => sumGroup(x, "busySeconds", group), "slot_seconds");
    case "postings_executed": return add((x) => x.postingsExecuted, "postings");
    case "paced_yields": return add((x) => x.pacedYields, "results");
    case "errors": return add((x) => x.errors, "results");
    case "retrieval_attempts": return add((x) => x.retrievalAttempts ?? 0, "attempts");
    case "retrieval_verified": return add((x) => x.retrievalVerified ?? 0, "attempts");
    case "slot_utilization":
      if (srcs.some((s) => s.capacity === null)) return { value: null, unit: "ratio", unavailable: srcs.length ? "rollup_has_no_per_interval_capacity" : "not_observed" };
      return ratioValue(slotUtilization(toIntervals(srcs), group), "ratio", srcs.length ? null : "not_observed");
    case "error_rate": {
      const er = errorRate(toIntervals(srcs), group ?? "execution");
      return ratioValue(er, "ratio", srcs.length ? er.unavailable : "not_observed");
    }
  }
}

export function parseMetric(metric: unknown, group: unknown, lane: unknown): { metric: string; group?: WorkGroup; lane?: string } {
  const laneName = lane === undefined || lane === "" ? undefined : String(lane);
  const vocab: readonly string[] = laneName ? LANE_METRICS : GLOBAL_METRICS;
  if (typeof metric !== "string" || !vocab.includes(metric)) bad(`metric must be one of ${vocab.join(", ")}${laneName ? " (lane series)" : ""}`);
  let g: WorkGroup | undefined;
  if (group !== undefined && group !== "") {
    if (laneName) bad("group does not apply to a lane series");
    if (!(WORK_GROUPS as readonly unknown[]).includes(group)) bad(`group must be one of ${WORK_GROUPS.join(", ")}`);
    if (!["dequeued", "busy_seconds", "slot_utilization", "error_rate"].includes(metric as string)) bad(`group does not apply to metric ${metric as string}`);
    g = group as WorkGroup;
  }
  return { metric: metric as string, ...(g ? { group: g } : {}), ...(laneName ? { lane: laneName } : {}) };
}

async function laneRows(db: DbDriver, r: Range, srcs: Src[], lane?: string): Promise<Map<string, Map<string, { results: number; errors: number; busySeconds: number }>>> {
  // hour -> lane -> totals, for hours served by the hourly rollup only (detailed hours read byLane from the intervals themselves).
  const hours = new Set(srcs.filter((s) => s.kind === "hourly").map((s) => s.hour));
  const out = new Map<string, Map<string, { results: number; errors: number; busySeconds: number }>>();
  if (hours.size === 0) return out;
  const rows = await db.query<{ hour_start_utc: string; lane: string; results: number; errors: number; busy_seconds: number }>(
    `SELECT hour_start_utc, lane, results, errors, busy_seconds FROM onboarding_metric_lane_hourly WHERE hour_start_utc >= ? AND hour_start_utc <= ?${lane ? " AND lane = ?" : ""}`, lane ? [r.fromIso, iso(r.toMs - HOUR_MS), lane] : [r.fromIso, iso(r.toMs - HOUR_MS)]);
  for (const x of rows) {
    if (!hours.has(x.hour_start_utc)) continue;
    const m = out.get(x.hour_start_utc) ?? new Map();
    m.set(x.lane, { results: x.results, errors: x.errors, busySeconds: x.busy_seconds });
    out.set(x.hour_start_utc, m);
  }
  return out;
}
function laneOf(s: Src, lane: string, hourly: Map<string, Map<string, { results: number; errors: number; busySeconds: number }>>): { results: number; errors: number; busySeconds: number } | null {
  if (s.kind === "interval") { const l = s.counters.byLane?.[lane]; return l ? { results: l.results, errors: l.errors, busySeconds: l.busySeconds } : null; }
  return hourly.get(s.hour)?.get(lane) ?? null;
}

// ---- series / summary ------------------------------------------------------------------------------------------------------------------
export interface SeriesBucket { bucketStartUtc: string; bucketEndUtc: string; windowSeconds: number; observedSeconds: number; sourceGranularitiesSeconds: number[]; sources: Array<"intervals" | "hourly_rollup">; segments: CoverageSegment[]; metric: MetricValue }
export async function readSeries(db: DbDriver, r: Range, p: { metric: string; group?: WorkGroup; lane?: string }): Promise<Record<string, unknown>> {
  const srcs = await loadSources(db, r);
  const buckets = buildBuckets(r, srcs);
  const segs = await coverageSegments(db, r.fromIso, r.toIso, r.nowIso, { policy: await readRetentionPolicy(db), ...(p.lane ? { lane: p.lane } : {}) });
  const hourly = p.lane ? await laneRows(db, r, srcs, p.lane) : new Map();
  const out: SeriesBucket[] = buckets.map((b) => {
    const bs = clipSegments(segs, b.startMs, b.endMs);
    const observed = observedSeconds(bs);
    let metric: MetricValue;
    if (p.lane) {
      const ls = b.srcs.map((s) => laneOf(s, p.lane!, hourly)).filter((x): x is NonNullable<typeof x> => x !== null);
      const key = p.metric === "busy_seconds" ? "busySeconds" : (p.metric as "results" | "errors");
      // A lane with no row in an OBSERVED bucket was watched and idle (0); only unobserved time is unknown (null).
      metric = observed > 0 ? { value: ls.reduce((n, x) => n + x[key], 0), unit: p.metric === "busy_seconds" ? "slot_seconds" : "results" } : { value: null, unit: p.metric === "busy_seconds" ? "slot_seconds" : "results", unavailable: "not_observed" };
    } else metric = globalMetric(p.metric as GlobalMetric, p.group, b.srcs, observed);
    return { bucketStartUtc: iso(b.startMs), bucketEndUtc: iso(b.endMs), windowSeconds: Math.round((b.endMs - b.startMs) / 1000), observedSeconds: observed,
      sourceGranularitiesSeconds: [...new Set(b.srcs.map((s) => s.granularity))].sort((x, y) => x - y), sources: [...new Set(b.srcs.map((s) => (s.kind === "interval" ? "intervals" : "hourly_rollup") as "intervals" | "hourly_rollup"))], segments: bs, metric };
  });
  return { range: { fromUtc: r.fromIso, toUtc: r.toIso }, granularity: r.granularity, metric: p.metric, ...(p.group ? { group: p.group } : {}), ...(p.lane ? { lane: p.lane } : {}),
    attribution: "rows fully inside [from,to) are attributed to the bucket containing their start", coverage: { observedSeconds: observedSeconds(segs), rangeSeconds: Math.round((r.toMs - r.fromMs) / 1000), segments: segs }, buckets: out };
}

export async function readSummary(db: DbDriver, r: Range): Promise<Record<string, unknown>> {
  const srcs = await loadSources(db, r);
  const buckets = buildBuckets(r, srcs); // same bound and attribution as the series: totals are identical for every granularity
  const segs = await coverageSegments(db, r.fromIso, r.toIso, r.nowIso, { policy: await readRetentionPolicy(db) });
  const observed = observedSeconds(segs);
  const used = buckets.flatMap((b) => b.srcs);
  const m = (metric: GlobalMetric, group?: WorkGroup) => globalMetric(metric, group, used, observed);
  const byGroup = (metric: "dequeued" | "busy_seconds") => Object.fromEntries(WORK_GROUPS.map((g) => [g, m(metric, g)]));
  const dispositions: Record<string, number> = {};
  for (const s of used) for (const [k, v] of Object.entries(s.counters.dispositions)) dispositions[k] = (dispositions[k] ?? 0) + (v ?? 0);
  return { range: { fromUtc: r.fromIso, toUtc: r.toIso }, granularity: r.granularity, bucketCount: buckets.length,
    attribution: "rows fully inside [from,to) are attributed to the bucket containing their start",
    coverage: { observedSeconds: observed, rangeSeconds: Math.round((r.toMs - r.fromMs) / 1000), ratio: ratio(observed, Math.round((r.toMs - r.fromMs) / 1000)), segments: segs },
    totals: { dequeued: byGroup("dequeued"), busySeconds: byGroup("busy_seconds"), postingsExecuted: m("postings_executed"), pacedYields: m("paced_yields"), errors: m("errors"),
      retrievalAttempts: m("retrieval_attempts"), retrievalVerified: m("retrieval_verified"), slotUtilization: m("slot_utilization"), errorRate: m("error_rate"),
      dispositions: observed > 0 ? dispositions : null },
    sources: { intervalRows: used.filter((s) => s.kind === "interval").length, hourlyRollupRows: used.filter((s) => s.kind === "hourly").length } };
}

// ---- lanes -----------------------------------------------------------------------------------------------------------------------------
const isLaneCursor = (x: unknown): x is { lane: string } => typeof x === "object" && x !== null && typeof (x as { lane?: unknown }).lane === "string";
export async function readLanes(db: DbDriver, r: Range, q: { lane?: unknown; family?: unknown; cursor?: unknown; limit?: unknown }): Promise<Record<string, unknown>> {
  const limit = parseLimit(q.limit);
  const cursor = decodeCursor(q.cursor, isLaneCursor);
  const laneFilter = q.lane === undefined || q.lane === "" ? undefined : String(q.lane);
  const family = q.family === undefined || q.family === "" ? undefined : String(q.family);
  const srcs = await loadSources(db, r);
  if (srcs.length > MAX_BUCKETS * 3) bad("the range holds too many rows for a lane listing; shorten the range");
  const hourly = await laneRows(db, r, srcs, laneFilter);
  const totals = new Map<string, { results: number; errors: number; busySeconds: number }>();
  const add = (lane: string, v: { results: number; errors: number; busySeconds: number }) => {
    const t = totals.get(lane) ?? { results: 0, errors: 0, busySeconds: 0 };
    t.results += v.results; t.errors += v.errors; t.busySeconds += v.busySeconds; totals.set(lane, t);
  };
  for (const s of srcs) {
    if (s.kind === "interval") { for (const [lane, v] of Object.entries(s.counters.byLane ?? {})) if (!laneFilter || lane === laneFilter) add(lane, v); }
    else for (const [lane, v] of hourly.get(s.hour) ?? []) add(lane, v);
  }
  const names = [...totals.keys()].filter((l) => !family || providerFamilyOf(l) === family).sort();
  const after = cursor ? names.filter((l) => l > cursor.lane) : names;
  const page = after.slice(0, limit);
  const policy = await readRetentionPolicy(db);
  const lanes = [];
  for (const lane of page) {
    const segs = await coverageSegments(db, r.fromIso, r.toIso, r.nowIso, { policy, lane });
    const t = totals.get(lane)!;
    lanes.push({ lane, family: providerFamilyOf(lane), itemized: lane !== OTHER_LANE, results: t.results, errors: t.errors, busySeconds: Math.round(t.busySeconds * 10) / 10,
      units: { results: "results", errors: "results", busySeconds: "slot_seconds" }, coverage: { observedSeconds: observedSeconds(segs), segments: segs } });
  }
  return { range: { fromUtc: r.fromIso, toUtc: r.toIso }, limit, nextCursor: after.length > limit ? encodeCursor({ lane: page[page.length - 1] }) : null, lanes };
}

// ---- alerts ----------------------------------------------------------------------------------------------------------------------------
const STATES: readonly AlertState[] = ["ok", "firing", "unavailable"];
const SEVERITIES: readonly AlertSeverity[] = ["critical", "warning"];
const isIdCursor = (x: unknown): x is { id: number } => typeof x === "object" && x !== null && Number.isInteger((x as { id?: unknown }).id);
export async function readAlerts(db: DbDriver, r: Range, q: { status?: unknown; severity?: unknown; cursor?: unknown; limit?: unknown }): Promise<Record<string, unknown>> {
  const limit = parseLimit(q.limit);
  const cursor = decodeCursor(q.cursor, isIdCursor);
  const status = q.status === undefined || q.status === "" ? undefined : q.status;
  const severity = q.severity === undefined || q.severity === "" ? undefined : q.severity;
  if (status !== undefined && !(STATES as readonly unknown[]).includes(status)) bad(`status must be one of ${STATES.join(", ")}`);
  if (severity !== undefined && !(SEVERITIES as readonly unknown[]).includes(severity)) bad(`severity must be one of ${SEVERITIES.join(", ")}`);
  const current = (await readAlertState(db)).filter((a) => (!status || a.state === status) && (!severity || a.severity === severity));
  const where = ["at_utc >= ?", "at_utc < ?"], params: Array<string | number> = [r.fromIso, r.toIso];
  if (status) { where.push("to_state = ?"); params.push(status as string); }
  if (severity) { where.push("severity = ?"); params.push(severity as string); }
  if (cursor) { where.push("id < ?"); params.push(cursor.id); }
  const rows = await db.query<{ id: number; alert_key: AlertKey; from_state: AlertState | null; to_state: AlertState; severity: AlertSeverity; reason: string | null; at_utc: string; evidence: string }>(
    `SELECT id, alert_key, from_state, to_state, severity, reason, at_utc, evidence FROM onboarding_alert_history WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`, [...params, limit + 1]);
  const page = rows.slice(0, limit);
  return { range: { fromUtc: r.fromIso, toUtc: r.toIso }, alertKeys: ALERT_KEYS, limit,
    // Current state and history are different things: `current` is the latest evaluation (not range-bound), `history` the state TRANSITIONS inside the range.
    current, history: page.map((x) => ({ id: x.id, alertKey: x.alert_key, fromState: x.from_state, toState: x.to_state, severity: x.severity, reason: x.reason, atUtc: x.at_utc, evidence: JSON.parse(x.evidence) as unknown })),
    nextCursor: rows.length > limit ? encodeCursor({ id: page[page.length - 1]!.id }) : null };
}
