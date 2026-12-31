// Task #728 (Story #719) — pure client contract for the canonical Onboarding Observability read models (Story #717).
// No imports and no I/O: request builders, DTO types and presenters live here so they are unit-testable under node:test.
// The UI never derives metrics: every number shown comes from the API response; this file only validates what the client SENDS
// (mirroring parseRange/parseMetric in src/onboarding-observability-read.ts) and classifies what came back.

export const GRANULARITIES = ["native", "hour", "day"] as const;
export type Granularity = (typeof GRANULARITIES)[number];
export const WORK_GROUPS = ["execution", "discovery", "maintenance"] as const;
export type WorkGroup = (typeof WORK_GROUPS)[number];
export const GLOBAL_METRICS = ["dequeued", "busy_seconds", "postings_executed", "paced_yields", "errors", "retrieval_attempts", "retrieval_verified", "slot_utilization", "error_rate"] as const;
export const LANE_METRICS = ["results", "errors", "busy_seconds"] as const;
export const GROUPABLE_METRICS: readonly string[] = ["dequeued", "busy_seconds", "slot_utilization", "error_rate"];
export const ALERT_STATUSES = ["ok", "firing", "unavailable"] as const;
export const ALERT_SEVERITIES = ["critical", "warning"] as const;
export const MAX_RANGE_DAYS = 366;
export const DEFAULT_LIMIT = 25;
export const MAX_LIMIT = 100;
export const OPERATOR_TIME_ZONE = "America/New_York";

// ---- DTOs (mirror the server read models) -------------------------------------------------------------------------------------------
export type SegmentState = "observed" | "gap" | "not_retained" | "no_matching_rows";
export type CoverageSegment = { fromUtc: string; toUtc: string; state: SegmentState; granularitySeconds: number | null; reason?: string };
export type MetricValue = { value: number | null; unit: string; numerator?: number; denominator?: number; unavailable?: string };
export type RangeEcho = { fromUtc: string; toUtc: string };
export type SummaryData = {
  range: RangeEcho; granularity: Granularity; bucketCount: number; attribution: string;
  coverage: { observedSeconds: number; rangeSeconds: number; ratio: { numerator: number; denominator: number; value: number | null }; segments: CoverageSegment[] };
  totals: {
    dequeued: Record<string, MetricValue>; busySeconds: Record<string, MetricValue>;
    postingsExecuted: MetricValue; pacedYields: MetricValue; errors: MetricValue; retrievalAttempts: MetricValue; retrievalVerified: MetricValue;
    slotUtilization: MetricValue; errorRate: MetricValue; dispositions: Record<string, number> | null;
  };
  sources: { intervalRows: number; hourlyRollupRows: number };
};
export type SeriesBucket = {
  bucketStartUtc: string; bucketEndUtc: string; windowSeconds: number; observedSeconds: number;
  sourceGranularitiesSeconds: number[]; sources: string[]; segments: CoverageSegment[]; metric: MetricValue;
};
export type SeriesData = {
  range: RangeEcho; granularity: Granularity; metric: string; group?: string; lane?: string; attribution: string;
  coverage: { observedSeconds: number; rangeSeconds: number; segments: CoverageSegment[] }; buckets: SeriesBucket[];
};
export type LaneRow = {
  lane: string; family: string; itemized: boolean; results: number; errors: number; busySeconds: number;
  units: { results: string; errors: string; busySeconds: string }; coverage: { observedSeconds: number; segments: CoverageSegment[] };
};
export type LanesData = { range: RangeEcho; limit: number; nextCursor: string | null; lanes: LaneRow[] };
export type AlertCurrent = { alertKey: string; state: string; severity: string; reason: string | null; sinceUtc: string; lastEvaluatedAt: string; resolvedAt: string | null; evidence: unknown };
export type AlertHistoryRow = { id: number; alertKey: string; fromState: string | null; toState: string; severity: string; reason: string | null; atUtc: string; evidence: unknown };
export type AlertsData = { range: RangeEcho; alertKeys: string[]; limit: number; current: AlertCurrent[]; history: AlertHistoryRow[]; nextCursor: string | null };
export type OnboardingTransitionEvent = {
  ts: string; level: string; component: string; event: string | null; runId: string; passId: string | null;
  lane: string | null; postingId: number | null; postingIds: number[]; workerId: string | null;
  workerClass: "execution" | "discovery" | "heavy" | "retry" | null; disposition: string | null; action: string | null;
  stage: string | null; reason: string | null; httpStatus: number | null; retryAfterSeconds: number | null; nextRetryAt: string | null;
  metadata: Record<string, unknown>;
};
export type OnboardingEventsData = { events: OnboardingTransitionEvent[]; totalMatched: number; asOf: string; filters: Record<string, unknown> };

// ---- request builders ---------------------------------------------------------------------------------------------------------------
export type RangeParams = { fromIso: string; toIso: string; granularity: Granularity };
const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/;

/** Throws on a combination the API would answer with a 400, so the UI never sends it. */
export function assertRange(r: RangeParams): void {
  if (!ISO_Z.test(r.fromIso) || !ISO_Z.test(r.toIso)) throw new Error("from and to must be UTC ISO 8601 instants ending in Z");
  const a = Date.parse(r.fromIso), b = Date.parse(r.toIso);
  if (!Number.isFinite(a) || !Number.isFinite(b)) throw new Error("from and to must be real instants");
  if (b <= a) throw new Error("to must be after from");
  if (b - a > MAX_RANGE_DAYS * 86_400_000) throw new Error(`the range may not exceed ${MAX_RANGE_DAYS} days`);
  if (!(GRANULARITIES as readonly string[]).includes(r.granularity)) throw new Error(`granularity must be one of ${GRANULARITIES.join(", ")}`);
}
function qs(entries: Array<[string, string | number | undefined]>): string {
  const p = new URLSearchParams();
  for (const [k, v] of entries) if (v !== undefined && v !== "") p.set(k, String(v));
  return `?${p.toString()}`;
}
const rangeEntries = (r: RangeParams): Array<[string, string]> => [["from", r.fromIso], ["to", r.toIso], ["granularity", r.granularity]];
const BASE = "/onboarding/observability";

export function summaryPath(r: RangeParams): string {
  assertRange(r);
  return `${BASE}/summary${qs(rangeEntries(r))}`;
}
export function seriesPath(r: RangeParams, p: { metric: string; group?: string; lane?: string }): string {
  assertRange(r);
  const lane = p.lane || undefined, group = p.group || undefined;
  const vocab: readonly string[] = lane ? LANE_METRICS : GLOBAL_METRICS;
  if (!vocab.includes(p.metric)) throw new Error(`metric must be one of ${vocab.join(", ")}${lane ? " (lane series)" : ""}`);
  if (group) {
    if (lane) throw new Error("group does not apply to a lane series");
    if (!(WORK_GROUPS as readonly string[]).includes(group)) throw new Error(`group must be one of ${WORK_GROUPS.join(", ")}`);
    if (!GROUPABLE_METRICS.includes(p.metric)) throw new Error(`group does not apply to metric ${p.metric}`);
  }
  return `${BASE}/series${qs([...rangeEntries(r), ["metric", p.metric], ["group", group], ["lane", lane]])}`;
}
function checkLimit(limit: number | undefined): number | undefined {
  if (limit === undefined) return undefined;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new Error(`limit must be an integer 1..${MAX_LIMIT}`);
  return limit;
}
export function lanesPath(r: RangeParams, p: { lane?: string; family?: string; cursor?: string; limit?: number } = {}): string {
  assertRange(r);
  return `${BASE}/lanes${qs([...rangeEntries(r), ["lane", p.lane], ["family", p.family], ["cursor", p.cursor], ["limit", checkLimit(p.limit)]])}`;
}
export function alertsPath(r: RangeParams, p: { status?: string; severity?: string; cursor?: string; limit?: number } = {}): string {
  assertRange(r);
  if (p.status && !(ALERT_STATUSES as readonly string[]).includes(p.status)) throw new Error(`status must be one of ${ALERT_STATUSES.join(", ")}`);
  if (p.severity && !(ALERT_SEVERITIES as readonly string[]).includes(p.severity)) throw new Error(`severity must be one of ${ALERT_SEVERITIES.join(", ")}`);
  return `${BASE}/alerts${qs([...rangeEntries(r), ["status", p.status], ["severity", p.severity], ["cursor", p.cursor], ["limit", checkLimit(p.limit)]])}`;
}
export function eventsPath(p: { lane?: string; postingId?: number; workerClass?: string; event?: string; sinceMinutes?: number; limit?: number } = {}): string {
  const limit = p.limit === undefined ? undefined : (() => { if (!Number.isInteger(p.limit) || p.limit! < 1 || p.limit! > 500) throw new Error("event limit must be an integer 1..500"); return p.limit; })();
  const since = p.sinceMinutes === undefined ? undefined : (() => { if (!Number.isInteger(p.sinceMinutes) || p.sinceMinutes! < 1 || p.sinceMinutes! > 1440) throw new Error("sinceMinutes must be an integer 1..1440"); return p.sinceMinutes; })();
  return `/onboarding/events${qs([["lane", p.lane], ["postingId", p.postingId], ["workerClass", p.workerClass], ["event", p.event], ["sinceMinutes", since], ["limit", limit]])}`;
}

// ---- ranges (presets resolve to explicit UTC instants; ET is presentation only) ----------------------------------------------------
export const RANGE_PRESETS = [
  { id: "1h", label: "Last 1 hour", hours: 1 },
  { id: "6h", label: "Last 6 hours", hours: 6 },
  { id: "24h", label: "Last 24 hours", hours: 24 },
  { id: "7d", label: "Last 7 days", hours: 168 },
] as const;
export type RangePresetId = (typeof RANGE_PRESETS)[number]["id"];
export function resolvePreset(id: RangePresetId, nowMs: number, granularity: Granularity): RangeParams {
  const p = RANGE_PRESETS.find((x) => x.id === id)!;
  const toMs = Math.floor(nowMs / 60_000) * 60_000;
  return { fromIso: new Date(toMs - p.hours * 3_600_000).toISOString(), toIso: new Date(toMs).toISOString(), granularity };
}

// ---- presentation -------------------------------------------------------------------------------------------------------------------
/** UTC instant -> operator ET string. The UTC source value is never altered; callers keep it for tooltips/requests. */
export function formatEt(utcIso: string): string {
  const ms = Date.parse(utcIso);
  if (!Number.isFinite(ms)) return utcIso;
  return new Intl.DateTimeFormat("en-US", { timeZone: OPERATOR_TIME_ZONE, year: "numeric", month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false, timeZoneName: "short" }).format(ms);
}

export type MetricView =
  | { kind: "value"; text: string; unit: string; fraction?: string }
  | { kind: "observed_zero"; text: string; unit: string; fraction?: string }
  | { kind: "unavailable"; reason: string; unit: string };
/** Display-only rounding for one number (never applied to stored/fetched values, chart scaling or equality checks): integers stay as they are,
 *  otherwise 1 decimal from 1000 up, 2 decimals from 1, and 3 significant digits below 1 so a small rate (0.0042) stays visibly non-zero.
 *  Binary-float artifacts (395607.89999999997) disappear; trailing zeros are dropped; no locale separators, so output is deterministic. */
export function formatMetricNumber(v: number): string {
  if (!Number.isFinite(v) || Number.isInteger(v)) return String(v);
  const a = Math.abs(v);
  const text = a >= 1000 ? v.toFixed(1) : a >= 1 ? v.toFixed(2) : v.toPrecision(3);
  return text.includes("e") ? text : String(Number(text));
}
/** Null is never zero: a null value is "unavailable" with the API's own reason; a numeric 0 is an observed zero. */
export function describeMetric(m: MetricValue | null | undefined): MetricView {
  if (!m) return { kind: "unavailable", reason: "not_returned", unit: "" };
  if (m.value === null || m.value === undefined) return { kind: "unavailable", reason: m.unavailable ?? "not_reported", unit: m.unit };
  const fraction = m.numerator !== undefined && m.denominator !== undefined ? `${formatMetricNumber(m.numerator)} / ${formatMetricNumber(m.denominator)}` : undefined;
  const base = { text: formatMetricNumber(m.value), unit: m.unit, ...(fraction ? { fraction } : {}) };
  return m.value === 0 ? { kind: "observed_zero", ...base } : { kind: "value", ...base };
}

const SEGMENT_LABEL: Record<SegmentState, string> = { observed: "Observed", gap: "Gap (not observed)", not_retained: "Not retained", no_matching_rows: "No matching rows" };
export function segmentLabel(s: SegmentState): string { return SEGMENT_LABEL[s] ?? s; }
/** Seconds per coverage state, summed from the positional segments the API returned (no inference). */
export function segmentTotals(segs: CoverageSegment[]): Record<SegmentState, number> {
  const out: Record<SegmentState, number> = { observed: 0, gap: 0, not_retained: 0, no_matching_rows: 0 };
  for (const s of segs) out[s.state] = (out[s.state] ?? 0) + Math.round((Date.parse(s.toUtc) - Date.parse(s.fromUtc)) / 1000);
  return out;
}

// ---- stale-response guard -----------------------------------------------------------------------------------------------------------
/** One per surface: a response may be applied only if no newer request began after it. */
export function createLatest() {
  let seq = 0;
  return { begin: (): number => ++seq, isCurrent: (token: number): boolean => token === seq };
}

// ---- cursor paging (backend keyset cursors; never sliced locally) --------------------------------------------------------------------
export type PageStack = { cursors: Array<string | undefined> };
export const firstPage = (): PageStack => ({ cursors: [undefined] });
export const currentCursor = (s: PageStack): string | undefined => s.cursors[s.cursors.length - 1];
export const pageNumber = (s: PageStack): number => s.cursors.length;
export const nextPage = (s: PageStack, nextCursor: string | null): PageStack => (nextCursor ? { cursors: [...s.cursors, nextCursor] } : s);
export const prevPage = (s: PageStack): PageStack => (s.cursors.length > 1 ? { cursors: s.cursors.slice(0, -1) } : s);
