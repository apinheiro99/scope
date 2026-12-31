// persistence-role: read-model — declared read contract over canonical tables; no writes outside its own derived rows, no I/O
// src/onboarding-alerts.ts — backend-derived onboarding alerts (Taiga SCOPE Task #737, Story #731, Epic #715).
// The ONLY alert calculator: it reads CLOSED metric intervals (Story #716/#720 semantics) and the thresholds of the Task #732 settings
// contract, and persists one current-state row per alert key plus an append-only history of state TRANSITIONS (migration v55).
// Nothing here parses logs, nothing infers state in the UI/API, and missing data is `unavailable`, never ok and never zero.
import type { DbDriver } from "./db/driver.ts";
import { readOnboardingObservabilitySettings, type OnboardingObservabilitySettings } from "../lib/onboarding-observability-settings.ts";
import { configuredCapacity, type IntervalCounters, type IntervalGauges, type CoverageState } from "./onboarding-metrics-contract.ts";

export const ALERT_KEYS = ["execution_starvation", "coverage_gap", "queue_depth", "low_slot_utilization", "success_ratio"] as const;
export type AlertKey = (typeof ALERT_KEYS)[number];
export type AlertState = "ok" | "firing" | "unavailable";
export type AlertSeverity = "critical" | "warning";
export const ALERT_SEVERITY: Record<AlertKey, AlertSeverity> = {
  execution_starvation: "critical", coverage_gap: "warning", queue_depth: "warning", low_slot_utilization: "warning", success_ratio: "warning",
};

interface Verdict { state: AlertState; reason: string | null; sinceMs: number; evidence: Record<string, unknown> }
interface Row { startMs: number; endMs: number; windowSeconds: number; granularity: number; coveredSeconds: number; counters: IntervalCounters; gauges: IntervalGauges | null }

const TOLERANCE_MS = 1000;
const MAX_LOOKBACK_MS = 7 * 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
/** A row whose whole window was observed; a partial row cannot prove continuity across its unobserved part. */
const full = (r: Row) => r.coveredSeconds >= r.windowSeconds - 1;
const contiguous = (a: Row, b: Row) => Math.abs(b.startMs - a.endMs) <= TOLERANCE_MS && full(a);

/**
 * The newest run of consecutive, contiguous rows ending at the latest row whose predicate is TRUE (null = cannot be established).
 * Returns the accumulated observed seconds, the run start, and why the run stopped: a clean `false` row, a `break` (hole, partial row
 * or unknown predicate: continuity cannot be established), or the start of the loaded window.
 */
function trailingRun(rows: Row[], predicate: (r: Row) => boolean | null): { seconds: number; startMs: number; stop: "false" | "break" | "start" } {
  let seconds = 0;
  let startMs = rows[rows.length - 1]!.startMs;
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!;
    if (!full(r)) return { seconds, startMs, stop: "break" }; // a partial row cannot prove continuity: its unobserved part is unknown
    const p = predicate(r);
    if (p === null) return { seconds, startMs, stop: "break" };
    if (!p) return { seconds, startMs, stop: "false" };
    seconds += r.coveredSeconds;
    startMs = r.startMs;
    if (i === 0) return { seconds, startMs, stop: "start" };
    if (!contiguous(rows[i - 1]!, r)) return { seconds, startMs, stop: "break" };
  }
  return { seconds, startMs, stop: "start" };
}

/** Duration alert over a predicate: firing after enough continuous OBSERVED seconds; a broken run that has not reached the duration cannot be established. */
function durationVerdict(rows: Row[], predicate: (r: Row) => boolean | null, thresholdSeconds: number, evidence: (latest: Row) => Record<string, unknown>): Verdict {
  const latest = rows[rows.length - 1]!;
  if (!latest.gauges) return { state: "unavailable", reason: "gauges_unavailable", sinceMs: latest.endMs, evidence: {} };
  const p = predicate(latest);
  if (p === null) return { state: "unavailable", reason: "gauges_unavailable", sinceMs: latest.endMs, evidence: evidence(latest) };
  if (!p) return { state: "ok", reason: null, sinceMs: latest.endMs, evidence: evidence(latest) };
  const run = trailingRun(rows, predicate);
  const ev = { ...evidence(latest), runObservedSeconds: run.seconds, thresholdSeconds, runStartUtc: iso(run.startMs) };
  if (run.seconds >= thresholdSeconds) return { state: "firing", reason: null, sinceMs: run.startMs, evidence: ev };
  if (run.stop === "break") return { state: "unavailable", reason: "coverage_gap", sinceMs: latest.endMs, evidence: ev };
  return { state: "ok", reason: null, sinceMs: latest.endMs, evidence: ev };
}

export function evaluateStarvation(rows: Row[], thresholdMinutes: number): Verdict {
  // Truly eligible Execution demand AND at least one free worker slot AND no Execution worker active AND no Execution busy time in the interval.
  const p = (r: Row): boolean | null => {
    if (!r.gauges) return null;
    const g = r.gauges;
    return g.eligibleExecutionDemand > 0 && configuredCapacity(g, "execution") - g.activeExecution > 0 && g.activeExecution === 0 && r.counters.busySeconds.execution === 0;
  };
  return durationVerdict(rows, p, thresholdMinutes * 60, (r) => ({ eligibleExecutionDemand: r.gauges?.eligibleExecutionDemand ?? null, executionCapacity: configuredCapacity(r.gauges, "execution"), activeExecution: r.gauges?.activeExecution ?? null, intervalEndUtc: iso(r.endMs) }));
}

export function evaluateLowSlotUtilization(rows: Row[], cfg: { thresholdPercent: number; durationMinutes: number } | null): Verdict {
  const latest = rows[rows.length - 1]!;
  if (cfg === null) return { state: "unavailable", reason: "disabled", sinceMs: latest.endMs, evidence: {} };
  const util = (r: Row): number | null => {
    const cap = configuredCapacity(r.gauges) * r.coveredSeconds;
    if (!r.gauges || cap <= 0) return null; // capacity cannot be established: not a zero utilization
    return (Object.values(r.counters.busySeconds).reduce((n, v) => n + v, 0) / cap) * 100;
  };
  // Only while truly eligible runnable demand exists; an interval without demand is a clean "not low", not unavailable.
  const p = (r: Row): boolean | null => {
    if (!r.gauges) return null;
    if (!(r.gauges.eligibleExecutionDemand > 0 || r.gauges.queueDiscovery > 0)) return false;
    const u = util(r);
    return u === null ? null : u < cfg.thresholdPercent;
  };
  return durationVerdict(rows, p, cfg.durationMinutes * 60, (r) => ({ utilizationPercent: util(r), thresholdPercent: cfg.thresholdPercent, intervalEndUtc: iso(r.endMs) }));
}

export function evaluateQueueDepth(rows: Row[], threshold: number | null): Verdict {
  const latest = rows[rows.length - 1]!;
  if (threshold === null) return { state: "unavailable", reason: "disabled", sinceMs: latest.endMs, evidence: {} };
  if (!latest.gauges) return { state: "unavailable", reason: "gauges_unavailable", sinceMs: latest.endMs, evidence: {} };
  const depth = latest.gauges.queueExecution + latest.gauges.queueDiscovery;
  const evidence = { depth, threshold, queueExecution: latest.gauges.queueExecution, queueDiscovery: latest.gauges.queueDiscovery, intervalEndUtc: iso(latest.endMs) };
  return { state: depth >= threshold ? "firing" : "ok", reason: null, sinceMs: latest.endMs, evidence };
}

export function evaluateSuccessRatio(latestEndMs: number, threshold: number | null): Verdict {
  // The canonical numerator/denominator is not in production data yet (Story #716): never evaluated, never ok.
  return { state: "unavailable", reason: threshold === null ? "disabled" : "no_canonical_formula", sinceMs: latestEndMs, evidence: {} };
}

/** Holes between consecutive observed rows that are at least `minIntervals` expected intervals long and that ended after `afterMs`. */
export function coverageHoles(rows: Row[], minIntervals: number, afterMs: number): { startMs: number; endMs: number; missingIntervals: number }[] {
  const holes: { startMs: number; endMs: number; missingIntervals: number }[] = [];
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1]!, b = rows[i]!;
    const hole = b.startMs - a.endMs;
    if (hole <= TOLERANCE_MS || b.startMs <= afterMs) continue;
    const missing = Math.floor((hole + TOLERANCE_MS) / (b.granularity * 1000));
    if (missing >= minIntervals) holes.push({ startMs: a.endMs, endMs: b.startMs, missingIntervals: missing });
  }
  return holes;
}

async function loadRows(db: DbDriver, nowIso: string, fromMs: number): Promise<Row[]> {
  const raw = await db.query<{ bucket_start_utc: string; bucket_end_utc: string; window_seconds: number; effective_granularity: number; coverage: CoverageState; covered_seconds: number; counters: string | null; gauges: string | null }>(
    "SELECT bucket_start_utc, bucket_end_utc, window_seconds, effective_granularity, coverage, covered_seconds, counters, gauges FROM onboarding_metric_intervals WHERE bucket_end_utc <= ? AND bucket_end_utc > ? ORDER BY bucket_start_utc",
    [nowIso, iso(fromMs)]);
  return raw.filter((r) => r.coverage !== "gap" && r.counters !== null && r.covered_seconds > 0).map((r) => ({
    startMs: Date.parse(r.bucket_start_utc), endMs: Date.parse(r.bucket_end_utc), windowSeconds: r.window_seconds, granularity: r.effective_granularity,
    coveredSeconds: r.covered_seconds, counters: JSON.parse(r.counters!) as IntervalCounters, gauges: r.gauges ? (JSON.parse(r.gauges) as IntervalGauges) : null,
  }));
}

type Tx = DbDriver;
async function transition(tx: Tx, key: AlertKey, from: AlertState | null, to: AlertState, reason: string | null, atMs: number, evidence: unknown): Promise<void> {
  await tx.query("INSERT INTO onboarding_alert_history (alert_key, from_state, to_state, severity, reason, at_utc, evidence) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [key, from, to, ALERT_SEVERITY[key], reason, iso(atMs), JSON.stringify(evidence)]);
}

/** Writes the verdict: always refreshes the current row, appends history ONLY when the state or its reason changed. Returns whether it changed. */
async function applyVerdict(tx: Tx, key: AlertKey, v: Verdict, nowIso: string): Promise<boolean> {
  const cur = (await tx.query<{ state: AlertState; reason: string | null; resolved_at: string | null }>("SELECT state, reason, resolved_at FROM onboarding_alert_state WHERE alert_key = ?", [key]))[0];
  const evidence = JSON.stringify(v.evidence);
  if (cur && cur.state === v.state && cur.reason === v.reason) {
    await tx.query("UPDATE onboarding_alert_state SET last_evaluated_at = ?, evidence = ? WHERE alert_key = ?", [nowIso, evidence, key]);
    return false;
  }
  const resolvedAt = cur?.state === "firing" && v.state !== "firing" ? iso(v.sinceMs) : v.state === "firing" ? null : cur?.resolved_at ?? null;
  await transition(tx, key, cur?.state ?? null, v.state, v.reason, v.sinceMs, v.evidence);
  await tx.query(
    `INSERT INTO onboarding_alert_state (alert_key, state, severity, reason, since_utc, last_evaluated_at, resolved_at, evidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(alert_key) DO UPDATE SET state = excluded.state, severity = excluded.severity, reason = excluded.reason, since_utc = excluded.since_utc, last_evaluated_at = excluded.last_evaluated_at, resolved_at = excluded.resolved_at, evidence = excluded.evidence`,
    [key, v.state, ALERT_SEVERITY[key], v.reason, iso(v.sinceMs), nowIso, resolvedAt, evidence]);
  return true;
}

export interface AlertEvaluation { evaluated: boolean; reason?: "no_new_closed_interval"; transitions: number; throughUtc?: string; silent?: boolean }

/** Verdict for an alert whose evidence is stale because the collector has been silent for the coverage-gap threshold: cannot be established, never ok. */
function silentVerdict(enabled: boolean, sinceMs: number): Verdict {
  return enabled ? { state: "unavailable", reason: "no_recent_data", sinceMs, evidence: {} } : { state: "unavailable", reason: "disabled", sinceMs, evidence: {} };
}

/**
 * One evaluator pass. It runs when (a) a CLOSED, FULLY OBSERVED interval newer than the last evaluated one exists (never once per 2-second
 * pass, a bucket never twice; a partial row is never a trigger and never proves continuity), or (b) the collector has gone silent for at least
 * `coverageGapIntervals` expected intervals, or (c) a live coverage gap is firing and may now be resolved. Thresholds are read once per pass, so
 * an edit applies to the NEXT evaluation and never rewrites history. State, history and the cursor are written in one transaction; a failure
 * leaves the cursor in place and the pass is retried. Silence is detected only while this process runs: a fully stopped orchestrator needs an
 * external watchdog.
 */
export async function evaluateAlertsIfNew(db: DbDriver, nowIso: string): Promise<AlertEvaluation> {
  const cursor = (await db.query<{ evaluated_through_utc: string }>("SELECT evaluated_through_utc FROM onboarding_alert_evaluation WHERE id = 1"))[0]?.evaluated_through_utc ?? null;
  const newestFull = (await db.query<{ e: string | null }>(
    "SELECT MAX(bucket_end_utc) AS e FROM onboarding_metric_intervals WHERE bucket_end_utc <= ? AND coverage = 'observed' AND counters IS NOT NULL AND covered_seconds >= window_seconds - 1", [nowIso]))[0]?.e ?? null;
  const lastObserved = (await db.query<{ e: string; g: number }>(
    "SELECT bucket_end_utc AS e, effective_granularity AS g FROM onboarding_metric_intervals WHERE bucket_end_utc <= ? AND coverage <> 'gap' AND counters IS NOT NULL AND covered_seconds > 0 ORDER BY bucket_end_utc DESC LIMIT 1", [nowIso]))[0] ?? null;
  const curGap = (await db.query<{ state: AlertState; since_utc: string }>("SELECT state, since_utc FROM onboarding_alert_state WHERE alert_key = 'coverage_gap'"))[0];
  const newData = newestFull !== null && (cursor === null || newestFull > cursor);
  const nowMs = Date.parse(nowIso);
  const settings: OnboardingObservabilitySettings = await readOnboardingObservabilitySettings(db);
  const a = settings.alerts;
  // Silence = at least N whole expected intervals elapsed since the last observed one; with no observed row at all nothing is expected yet.
  const lastObsEndMs = lastObserved ? Date.parse(lastObserved.e) : null;
  const missingNow = lastObserved && lastObsEndMs !== null ? Math.floor((nowMs - lastObsEndMs + TOLERANCE_MS) / (lastObserved.g * 1000)) : 0;
  const silent = lastObsEndMs !== null && missingNow >= a.coverageGapIntervals;
  const gapFiring = curGap?.state === "firing";
  if (!newData && !silent && !gapFiring) return { evaluated: false, reason: "no_new_closed_interval", transitions: 0 };

  const intervalMs = settings.aggregationIntervalMinutes * 60_000;
  const longestMs = Math.max(a.executionStarvationMinutes, a.lowSlotUtilization?.durationMinutes ?? 0) * 60_000;
  const cursorMs = cursor ? Date.parse(cursor) : null;
  const fromMs = Math.max(nowMs - MAX_LOOKBACK_MS, Math.min(nowMs - (longestMs + 2 * intervalMs), (cursorMs ?? nowMs) - 2 * intervalMs));
  const allRows = await loadRows(db, nowIso, fromMs);
  const newestFullMs = newestFull ? Date.parse(newestFull) : null;
  // Verdicts use rows up to the newest FULLY observed one: trailing partial rows are never the latest evidence.
  const rows = newestFullMs === null ? [] : allRows.filter((r) => r.endMs <= newestFullMs);
  let transitions = 0;
  await db.transaction(async (tx) => {
    if (newData && rows.length > 0) {
      const latest = rows[rows.length - 1]!;
      const verdicts: [AlertKey, Verdict][] = [
        ["execution_starvation", evaluateStarvation(rows, a.executionStarvationMinutes)],
        ["queue_depth", evaluateQueueDepth(rows, a.queueDepthWarning)],
        ["low_slot_utilization", evaluateLowSlotUtilization(rows, a.lowSlotUtilization)],
        ["success_ratio", evaluateSuccessRatio(latest.endMs, a.successRatioWarning)],
      ];
      for (const [key, v] of verdicts) if (await applyVerdict(tx, key, v, nowIso)) transitions++;
    }
    // Coverage gap. (1) A live firing gap resolves when observed coverage returns, at the start of the first row after it began.
    const liveSinceMs = gapFiring ? Date.parse(curGap!.since_utc) : null;
    if (gapFiring && !silent) {
      // Resolved at the start of the first observed row back; if the threshold was raised with no data back yet, the gap is simply no longer one NOW.
      const resume = allRows.find((r) => r.startMs >= liveSinceMs! - TOLERANCE_MS);
      if (await applyVerdict(tx, "coverage_gap", { state: "ok", reason: null, sinceMs: resume ? Math.max(resume.startMs, liveSinceMs!) : nowMs, evidence: { resolvedFromLiveGap: true, lastObservedUtc: lastObserved?.e ?? null, thresholdIntervals: a.coverageGapIntervals } }, nowIso)) transitions++;
    }
    // (2) Holes that already ended (data resumed before they could be seen live) are recorded once, fired at their start and resolved at their end.
    for (const h of coverageHoles(allRows, a.coverageGapIntervals, cursorMs ?? 0)) {
      if (liveSinceMs !== null && Math.abs(h.startMs - liveSinceMs) <= TOLERANCE_MS) continue; // already fired live: resolved above
      const evidence = { missingIntervals: h.missingIntervals, fromUtc: iso(h.startMs), toUtc: iso(h.endMs), thresholdIntervals: a.coverageGapIntervals };
      await transition(tx, "coverage_gap", "ok", "firing", null, h.startMs, evidence);
      await transition(tx, "coverage_gap", "firing", "ok", null, h.endMs, evidence);
      await tx.query(
        `INSERT INTO onboarding_alert_state (alert_key, state, severity, reason, since_utc, last_evaluated_at, resolved_at, evidence) VALUES ('coverage_gap', 'ok', 'warning', NULL, ?, ?, ?, ?)
         ON CONFLICT(alert_key) DO UPDATE SET state = 'ok', reason = NULL, since_utc = excluded.since_utc, last_evaluated_at = excluded.last_evaluated_at, resolved_at = excluded.resolved_at, evidence = excluded.evidence`,
        [iso(h.endMs), nowIso, iso(h.endMs), JSON.stringify(evidence)]);
      transitions += 2;
    }
    // (3) Silence NOW: the gap fires while no row arrives (never a zero), and every enabled evidence-based alert becomes unavailable, not ok.
    if (silent && lastObsEndMs !== null) {
      const evidence = { missingIntervals: missingNow, lastObservedUtc: lastObserved!.e, thresholdIntervals: a.coverageGapIntervals };
      if (await applyVerdict(tx, "coverage_gap", { state: "firing", reason: null, sinceMs: liveSinceMs ?? lastObsEndMs, evidence }, nowIso)) transitions++;
      const stale: [AlertKey, boolean][] = [["execution_starvation", true], ["queue_depth", a.queueDepthWarning !== null], ["low_slot_utilization", a.lowSlotUtilization !== null]];
      for (const [key, enabled] of stale) if (await applyVerdict(tx, key, silentVerdict(enabled, lastObsEndMs), nowIso)) transitions++;
    } else if ((await tx.query<{ n: number }>("SELECT COUNT(*) AS n FROM onboarding_alert_state WHERE alert_key = 'coverage_gap'"))[0]!.n === 0) {
      await applyVerdict(tx, "coverage_gap", { state: "ok", reason: null, sinceMs: lastObsEndMs ?? nowMs, evidence: { thresholdIntervals: a.coverageGapIntervals } }, nowIso);
    } else {
      await tx.query("UPDATE onboarding_alert_state SET last_evaluated_at = ? WHERE alert_key = 'coverage_gap'", [nowIso]);
    }
    if (newData) {
      await tx.query(
        `INSERT INTO onboarding_alert_evaluation (id, evaluated_through_utc, evaluated_at) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET evaluated_through_utc = excluded.evaluated_through_utc, evaluated_at = excluded.evaluated_at`, [newestFull!, nowIso]);
    }
  });
  return { evaluated: true, transitions, throughUtc: newData ? newestFull! : undefined, silent };
}

export interface AlertStateRow { alertKey: AlertKey; state: AlertState; severity: AlertSeverity; reason: string | null; sinceUtc: string; lastEvaluatedAt: string; resolvedAt: string | null; evidence: unknown }
/** The canonical current state (read-only; HTTP/MCP/UI exposure belongs to Stories #717/#718/#719). */
export async function readAlertState(db: DbDriver): Promise<AlertStateRow[]> {
  const rows = await db.query<{ alert_key: AlertKey; state: AlertState; severity: AlertSeverity; reason: string | null; since_utc: string; last_evaluated_at: string; resolved_at: string | null; evidence: string }>(
    "SELECT alert_key, state, severity, reason, since_utc, last_evaluated_at, resolved_at, evidence FROM onboarding_alert_state ORDER BY alert_key");
  return rows.map((r) => ({ alertKey: r.alert_key, state: r.state, severity: r.severity, reason: r.reason, sinceUtc: r.since_utc, lastEvaluatedAt: r.last_evaluated_at, resolvedAt: r.resolved_at, evidence: JSON.parse(r.evidence) }));
}
