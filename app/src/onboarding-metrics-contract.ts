// src/onboarding-metrics-contract.ts — frozen v1 contract of the historical onboarding metrics (Taiga SCOPE Story #716,
// Task #724, Epic #715). The backend is the only metric calculator: the interval writer (Task #725), the HTTP/MCP read
// models and the UI all reuse these types and formulas, never recompute a ratio of their own.
//
// Rules every metric here obeys:
//  - UTC canonical storage (ISO 8601 with Z); ET is a presentation concern.
//  - A ratio reports numerator and denominator and is `null` (never 0) when the denominator is 0 or coverage is unavailable.
//  - A missing or gap interval is UNKNOWN: it is excluded from every denominator and never counted as healthy or idle.
//  - Distinct units stay distinct: postings, lanes and attempts are different counters.
//  - Historical age samples use the interval's bucketEndUtc as asOf; an old bucket is never aged against wall-clock now.
//  - The trace JSONL is diagnostic only. Nothing here may be reconstructed from it.

export const METRICS_SCHEMA_VERSION = 1;
export const DEFAULT_INTERVAL_SECONDS = 300;
export const MIN_INTERVAL_MINUTES = 1;
export const MAX_INTERVAL_MINUTES = 60;

/** Where an interval row came from. Only `pool_collector` is written by this version. */
export type MetricSource = "pool_collector";

/**
 * observed: the collector covered the whole bucket. partial: it covered part of it (a pass started or ended inside the
 * bucket); the row carries its own coveredSeconds and the denominators use that, not windowSeconds. gap: an explicit marker
 * with a reason; carries no metrics. A bucket with no row at all is also unknown (see `coverageOf`).
 */
export type CoverageState = "observed" | "partial" | "gap";
export type GapReason = "collector_not_running" | "maintenance_window" | "process_restart" | "unknown";

export type WorkGroup = "execution" | "discovery" | "heavy" | "retry" | "maintenance";
export const WORK_GROUPS: readonly WorkGroup[] = ["execution", "discovery", "heavy", "retry", "maintenance"];

/**
 * Canonical disposition vocabulary, exactly the one the pool result already uses (PoolLaneResult.disposition). `not_due` is
 * recorded but is not an attempt: nothing ran, so it stays out of the Error Rate denominator.
 */
export const DISPOSITIONS = ["not_due", "executed", "stepped", "yielded_waiting", "yielded_cooldown", "claimed_elsewhere", "skipped", "finished", "error"] as const;
export type Disposition = (typeof DISPOSITIONS)[number];

/** Idle reasons the pool can actually observe today; anything else is rejected rather than invented. */
export const IDLE_REASONS = ["queue_empty_work_in_flight", "discovery_held_slot_reserved_for_execution", "no_dequeueable_item", "unknown"] as const;
export type IdleReason = (typeof IDLE_REASONS)[number];

/** Seconds per group. Occupied = a worker held an item of that group; idle is free capacity with a reason. */
export interface IntervalCounters {
  /** Items taken off the queue, by group. Unit: items (execution items are postings, discovery items are lanes). */
  dequeued: Record<WorkGroup, number>;
  /** Worker-slot seconds spent holding an item, by group. */
  busySeconds: Record<WorkGroup, number>;
  /** Free worker-slot seconds by observed reason. */
  idleSeconds: Partial<Record<IdleReason, number>>;
  /** Results by canonical disposition. Unit: item results, not postings. */
  dispositions: Partial<Record<Disposition, number>>;
  /** Postings an `executed` result actually covered. Unit: postings. */
  postingsExecuted: number;
  /** Paced yields (a host pacing window was not open). Unit: item results. */
  pacedYields: number;
  /** Pool control-flow errors (a thrown exception around an item, disposition `error`). NOT retrieval failures: see retrievalAttempts. Unit: item results. */
  errors: number;
  /**
   * Real retrieval attempts, EXECUTION work only (retrieval is what the Execution group does; Discovery and Maintenance have no attempt source).
   * Each attempt is recorded by the retrieval worker WHEN it settles, with that event's own timestamp, so it lands in the bucket it happened in,
   * never in the bucket where a longer retrieval cycle happened to finish. Paced, refused, skipped or finished items attempt nothing. Unit: attempts.
   * A row WITHOUT this field predates the counters: its retrieval metrics are unknown (see errorRate), never zero.
   */
  retrievalAttempts?: number;
  /** Of those, attempts that ended verified. */
  retrievalVerified?: number;
  /** The failed attempts, split by what happened next: retried (incl. throttled), exhausted, terminal. attempted = verified + retried + exhausted + terminal. */
  retrievalRetried?: number;
  retrievalExhausted?: number;
  retrievalTerminal?: number;
  /** Attempts an executor reported without per-attempt outcomes (no event, no time): kept out of the Error Rate, which then is unavailable for that range. */
  retrievalUnclassified?: number;
  /** Rollup only: seconds of the hour covered by detailed rows that predate the retrieval counters. > 0 makes the hour's retrieval metrics unavailable. */
  retrievalUnknownSeconds?: number;
  /** Per provider lane (never per posting, bounded to MAX_LANES_PER_BUCKET): item results, errors and busy slot-seconds, plus the lane's retrieval outcome counters. */
  byLane?: Record<string, LaneCounters>;
  /** True when lanes beyond the cap were folded into OTHER_LANE: the per-lane view is then bounded, never silently incomplete. */
  laneOverflow?: boolean;
}
/** Retrieval fields are absent on rows that predate them (unknown, not zero). Pool `errors` stay distinct from retrieval failures. */
export interface LaneCounters {
  results: number; errors: number; busySeconds: number;
  attempts?: number; verified?: number; retried?: number; exhausted?: number; terminal?: number;
  /** Real operations on this lane whose outcome could not be trusted (lease lost, settlement failed): the lane has no Error Rate while any exist. */
  unclassified?: number;
}
export const MAX_LANES_PER_BUCKET = 200;
/** Aggregate of every lane beyond the cap. Not a real lane: a lane view must show it as "other (not itemized)". */
export const OTHER_LANE = "__other__";

/** Point-in-time gauges sampled at bucketEndUtc. */
export type WorkerCapacityGauge = { execution: number; discovery: number; heavy: number; retry: number };

export interface IntervalGauges {
  /** ADR-0093: configured maximum concurrency per specialized worker class. */
  capacity?: WorkerCapacityGauge;
  /** Legacy v1 rows only. New writers never emit this field. */
  poolSize?: number;
  activeExecution: number;
  activeDiscovery: number;
  activeHeavy?: number;
  activeRetry?: number;
  /** Execution demand the dispatcher considers eligible now (not a raw row count). */
  eligibleExecutionDemand: number;
  queueExecution: number;
  queueDiscovery: number;
  queueHeavy?: number;
  queueRetry?: number;
  pacedHeldPostings: number;
  pacedHeldLanes: number;
  /** Oldest active claim age in seconds at bucketEndUtc (asOf = bucketEndUtc); null when no claim is active. */
  oldestClaimAgeSeconds: number | null;
  /** Seconds between the bucket end and the moment these gauges were sampled (flush time). 0 for an open bucket flushed at pass end. */
  sampleLagSeconds?: number;
}

/** One persisted interval. The canonical fields every row exposes, whatever its coverage. */
export interface MetricInterval {
  schemaVersion: number;
  bucketStartUtc: string;
  bucketEndUtc: string;
  windowSeconds: number;
  /** Configured bucket length at write time, seconds (default 300). */
  effectiveGranularity: number;
  source: MetricSource;
  coverage: CoverageState;
  /** Seconds of the bucket the collector actually observed; equals windowSeconds when `observed`, 0 when `gap`. */
  coveredSeconds: number;
  gapReason: GapReason | null;
  /** Null when coverage is `gap`. */
  counters: IntervalCounters | null;
  gauges: IntervalGauges | null;
}

/** A ratio with its parts. `value` is null whenever it is not defined. */
export interface Ratio {
  numerator: number;
  denominator: number;
  value: number | null;
}

export function ratio(numerator: number, denominator: number): Ratio {
  return { numerator, denominator, value: denominator > 0 ? numerator / denominator : null };
}

export function emptyCounters(): IntervalCounters {
  return {
    dequeued: { execution: 0, discovery: 0, heavy: 0, retry: 0, maintenance: 0 },
    busySeconds: { execution: 0, discovery: 0, heavy: 0, retry: 0, maintenance: 0 },
    idleSeconds: {},
    dispositions: {},
    postingsExecuted: 0,
    pacedYields: 0,
    errors: 0,
    retrievalAttempts: 0,
    retrievalVerified: 0,
    retrievalRetried: 0,
    retrievalExhausted: 0,
    retrievalTerminal: 0,
    retrievalUnclassified: 0,
  };
}

/** The intervals that count toward any denominator: observed or partial, with metrics present. Gaps and absent buckets never do. */
export function observed(intervals: MetricInterval[]): MetricInterval[] {
  return intervals.filter((i) => i.coverage !== "gap" && i.counters !== null && i.coveredSeconds > 0);
}

/**
 * Measured coverage = observed seconds / expected seconds over the requested range. Expected is the full range, so a
 * missing bucket lowers it. No hardcoded target.
 */
export function coverage(intervals: MetricInterval[], rangeStartUtc: string, rangeEndUtc: string): Ratio {
  const expected = Math.max(0, (Date.parse(rangeEndUtc) - Date.parse(rangeStartUtc)) / 1000);
  const covered = observed(intervals).reduce((n, i) => n + i.coveredSeconds, 0);
  return ratio(Math.min(covered, expected), expected);
}

/**
 * Slot Utilization = occupied worker-slot seconds / observable configured-capacity seconds. Capacity seconds of an interval
 * are the configured class maximum (or the sum of maxima for total utilization) x coveredSeconds; gaps remain unknown.
 * `group` limits the numerator to one group; the denominator stays the whole capacity, so group shares add up to the total.
 */
export function configuredCapacity(g: IntervalGauges | null, group?: WorkGroup): number {
  if (!g) return 0;
  if (g.capacity) {
    if (group && group !== "maintenance") return g.capacity[group];
    return g.capacity.execution + g.capacity.discovery + g.capacity.heavy + g.capacity.retry;
  }
  return g.poolSize ?? 0; // historical v1 compatibility only
}

export function slotUtilization(intervals: MetricInterval[], group?: WorkGroup): Ratio {
  let busy = 0;
  let capacity = 0;
  for (const i of observed(intervals)) {
    const c = i.counters!;
    capacity += configuredCapacity(i.gauges, group) * i.coveredSeconds;
    busy += group ? (c.busySeconds[group] ?? 0) : WORK_GROUPS.reduce((n, g) => n + (c.busySeconds[g] ?? 0), 0);
  }
  return ratio(busy, capacity);
}

export type ErrorRateUnavailable = "no_attempt_source_for_group" | "legacy_rows" | "unclassified_attempts";
/** A Ratio plus the metric's own coverage: `unavailable` says why the ratio is not defined, `unknownSeconds` how much observed time could not be classified. */
export interface ErrorRateResult extends Ratio {
  unavailable: ErrorRateUnavailable | null;
  /** Observed seconds of rows whose retrieval counters are missing (predate them) or carry unclassified attempts. */
  unknownSeconds: number;
  /** Observed seconds whose retrieval counters are complete. */
  knownSeconds: number;
}

/**
 * Error Rate = failed retrieval attempts / retrieval attempts in the period. Retrieval attempts are EXECUTION work: for any other
 * group there is no attempt source and the metric is unavailable (pool dispositions are never recycled into it).
 * attempts and failures come from per-attempt outcomes the retrieval worker recorded with their own event time; failed = attempted - verified.
 * Items that attempted nothing (paced, claim refused, skipped, finished, cooldown) are in neither part, and pool control-flow `errors` are a
 * different thing. The ratio is metric-specific: if ANY observed row in the range lacks the retrieval counters (it predates them, or the rollup
 * of its hour contained such rows) or carries unclassified attempts, the metric is UNAVAILABLE for the whole range (value null, reason and
 * unknown seconds reported) instead of a partial ratio posing as the full-period rate. Null as well when there were no attempts.
 */
export function errorRate(intervals: MetricInterval[], group: WorkGroup = "execution"): ErrorRateResult {
  if (group !== "execution") return { ...ratio(0, 0), unavailable: "no_attempt_source_for_group", unknownSeconds: 0, knownSeconds: 0 };
  let failed = 0, attempts = 0, unknownSeconds = 0, knownSeconds = 0;
  let reason: ErrorRateUnavailable | null = null;
  for (const i of observed(intervals)) {
    const c = i.counters!;
    if (c.retrievalAttempts === undefined) { reason ??= "legacy_rows"; unknownSeconds += i.coveredSeconds; continue; } // a detailed row with no counters: all of it unknown
    if ((c.retrievalUnknownSeconds ?? 0) > 0) { // a rollup knows exactly how much of its covered time came from pre-counter rows
      const unknown = Math.min(c.retrievalUnknownSeconds!, i.coveredSeconds);
      reason ??= "legacy_rows"; unknownSeconds += unknown; knownSeconds += i.coveredSeconds - unknown; continue;
    }
    if ((c.retrievalUnclassified ?? 0) > 0) { reason = reason === "legacy_rows" ? reason : "unclassified_attempts"; unknownSeconds += i.coveredSeconds; continue; }
    knownSeconds += i.coveredSeconds;
    attempts += c.retrievalAttempts;
    failed += Math.max(0, c.retrievalAttempts - (c.retrievalVerified ?? 0));
  }
  if (reason) return { ...ratio(0, 0), unavailable: reason, unknownSeconds, knownSeconds };
  return { ...ratio(failed, attempts), unavailable: null, unknownSeconds: 0, knownSeconds };
}

/** Per-lane Error Rate from lane-hour rows (null = predates the counters; unclassified > 0 = a real operation of the lane has no trusted outcome). Either makes the lane's range unavailable. */
export function laneErrorRate(rows: Array<{ attempts: number | null; verified: number | null; unclassified: number | null }>): Ratio & { unavailable: "legacy_rows" | "unclassified_attempts" | null } {
  let a = 0, v = 0;
  for (const r of rows) {
    if (r.attempts === null || r.verified === null || r.unclassified === null) return { ...ratio(0, 0), unavailable: "legacy_rows" };
    a += r.attempts; v += r.verified;
  }
  if (rows.some((r) => (r.unclassified ?? 0) > 0)) return { ...ratio(0, 0), unavailable: "unclassified_attempts" };
  return { ...ratio(Math.max(0, a - v), a), unavailable: null };
}

/**
 * Claim Age in seconds = asOf - claimedAt, from the persisted claim. Null when there is no active claim. For a historical
 * interval asOf is bucketEndUtc; the sample must have been persisted with that interval, never rebuilt from the live DB.
 */
export function claimAgeSeconds(claimedAtUtc: string | null, asOfUtc: string): number | null {
  if (claimedAtUtc === null) return null;
  const age = (Date.parse(asOfUtc) - Date.parse(claimedAtUtc)) / 1000;
  return Number.isFinite(age) && age >= 0 ? Math.round(age) : null;
}

/** Idle seconds by reason, summed over observed intervals, with the observable capacity as denominator. */
export function idleByReason(intervals: MetricInterval[]): { byReason: Partial<Record<IdleReason, Ratio>>; capacitySeconds: number } {
  const totals: Partial<Record<IdleReason, number>> = {};
  let capacity = 0;
  for (const i of observed(intervals)) {
    capacity += configuredCapacity(i.gauges) * i.coveredSeconds;
    for (const [k, v] of Object.entries(i.counters!.idleSeconds)) totals[k as IdleReason] = (totals[k as IdleReason] ?? 0) + (v ?? 0);
  }
  const byReason: Partial<Record<IdleReason, Ratio>> = {};
  for (const [k, v] of Object.entries(totals)) byReason[k as IdleReason] = ratio(v ?? 0, capacity);
  return { byReason, capacitySeconds: capacity };
}

/** Aligns an instant down to the start of its bucket (UTC, epoch-aligned, so buckets never straddle a restart). */
export function bucketStart(at: Date, granularitySeconds: number = DEFAULT_INTERVAL_SECONDS): Date {
  const ms = granularitySeconds * 1000;
  return new Date(Math.floor(at.getTime() / ms) * ms);
}

/** The configured interval is an integer number of minutes 1..60 (Story #731 makes it DB-driven; the default stays 5). */
export function validIntervalMinutes(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= MIN_INTERVAL_MINUTES && n <= MAX_INTERVAL_MINUTES;
}
