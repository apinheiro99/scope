// persistence-role: store — owner of its tables; every statement goes through DbDriver / the caller connection
// src/onboarding-metrics-collector.ts — accumulates the pool's activity into epoch-aligned buckets and persists them to
// onboarding_metric_intervals at interval boundaries (Taiga SCOPE Task #725, Story #716, contract: onboarding-metrics-contract.ts).
// In-memory counters only between flushes: no per-event and no per-posting DB write. Busy/idle spans are split across the
// bucket boundaries they cross, so a long item never lands entirely in the bucket where it ended. Coverage is the part of a
// bucket the collector actually watched (a pass can start or end inside it). A failed DB write never reaches the scheduler.
import type { DbDriver } from "./db/driver.ts";
import {
  DEFAULT_INTERVAL_SECONDS, MAX_LANES_PER_BUCKET, type LaneCounters, claimAgeSeconds, METRICS_SCHEMA_VERSION, OTHER_LANE, emptyCounters,
  type Disposition, type IdleReason, type IntervalCounters, type IntervalGauges, type MetricInterval, type WorkGroup, type WorkerCapacityGauge,
} from "./onboarding-metrics-contract.ts";

/** A bucket flushed more than this long after its end is flagged by sampleLagSeconds and carries no claim age. */
const GAUGE_LAG_TOLERANCE_S = 60;

interface Bucket { counters: IntervalCounters; spans: Array<[number, number]>; gauges: IntervalGauges | null; writeId: string }
let instanceSeq = 0;

export interface CollectorOptions {
  granularitySeconds?: number;
  /** New production writers use per-class capacity. `poolSize` remains test/legacy compatibility only. */
  capacity?: WorkerCapacityGauge;
  poolSize?: number;
  /** Point-in-time gauges, sampled when a bucket is flushed. */
  sampleGauges: () => Omit<IntervalGauges, "capacity" | "poolSize" | "oldestClaimAgeSeconds">;
  /** Persisted claimedAt of the oldest active claim, or null. Never reconstructed. */
  oldestClaimAt?: () => Promise<string | null>;
}

const iso = (ms: number) => new Date(ms).toISOString();
const HOUR_MS = 3_600_000;

export class MetricsCollector {
  private readonly granMs: number;
  private readonly buckets = new Map<number, Bucket>();
  private watchedSince: number | null = null;
  flushErrors = 0;
  /** Stable id of one bucket payload; reused on a retry so an ambiguous failure can never double-apply it. */
  private readonly instanceId = `${process.pid}-${Date.now().toString(36)}-${++instanceSeq}`;
  private seq = 0;
  private chain: Promise<void> = Promise.resolve();

  private readonly db: DbDriver;
  private readonly opts: CollectorOptions;

  constructor(db: DbDriver, opts: CollectorOptions) {
    this.db = db;
    this.opts = opts;
    this.granMs = (opts.granularitySeconds ?? DEFAULT_INTERVAL_SECONDS) * 1000;
  }

  private bucket(startMs: number): Bucket {
    let b = this.buckets.get(startMs);
    if (!b) { b = { counters: emptyCounters(), spans: [], gauges: null, writeId: `${this.instanceId}:${startMs}:${++this.seq}` }; this.buckets.set(startMs, b); }
    return b;
  }
  // Bucket geometry: epoch-aligned to the granularity AND clipped at every hour boundary, so a row never crosses an hour (a
  // 7-minute bucket that would straddle :00 is cut into two shorter rows). That keeps hourly rollups exact for any interval 1..60.
  private startOf(ms: number): number { return Math.max(Math.floor(ms / this.granMs) * this.granMs, Math.floor(ms / HOUR_MS) * HOUR_MS); }
  private endOf(startMs: number): number { return Math.min(Math.floor(startMs / this.granMs) * this.granMs + this.granMs, Math.floor(startMs / HOUR_MS) * HOUR_MS + HOUR_MS); }

  /** The collector starts watching: time from now on counts as covered. */
  begin(nowMs: number): void { if (this.watchedSince === null) this.watchedSince = nowMs; }

  /** Adds the watched span [watchedSince, nowMs] to the buckets it overlaps, then restarts the span at nowMs. */
  private accrueCoverage(nowMs: number): void {
    if (this.watchedSince === null) return;
    for (let s = this.startOf(this.watchedSince); s < nowMs; s = this.endOf(s)) {
      const e = this.endOf(s);
      const overlap = Math.min(nowMs, e) - Math.max(this.watchedSince, s);
      if (overlap > 0) this.bucket(s).spans.push([Math.max(this.watchedSince, s) - s, Math.min(nowMs, e) - s]);
    }
    this.watchedSince = nowMs;
  }

  private spread(fromMs: number, toMs: number, apply: (b: Bucket, ms: number) => void): void {
    for (let s = this.startOf(fromMs); s < toMs; s = this.endOf(s)) {
      const overlap = Math.min(toMs, this.endOf(s)) - Math.max(fromMs, s);
      if (overlap > 0) apply(this.bucket(s), overlap);
    }
  }

  private lane(c: IntervalCounters, lane: string | undefined): LaneCounters | null {
    if (!lane || lane.startsWith("maintenance:") || lane.startsWith("posting:")) return null; // lanes only, never per posting
    const map = (c.byLane ??= {});
    if (!map[lane] && Object.keys(map).filter((k) => k !== OTHER_LANE).length >= MAX_LANES_PER_BUCKET) {
      c.laneOverflow = true; // lanes beyond the cap are accounted under OTHER_LANE, never dropped
      return (map[OTHER_LANE] ??= newLane());
    }
    return (map[lane] ??= newLane());
  }

  busy(group: WorkGroup, fromMs: number, toMs: number, lane?: string): void {
    this.spread(fromMs, toMs, (b, ms) => { b.counters.busySeconds[group] += ms / 1000; const l = this.lane(b.counters, lane); if (l) l.busySeconds += ms / 1000; });
  }
  idle(reason: IdleReason, fromMs: number, toMs: number): void {
    this.spread(fromMs, toMs, (b, ms) => { b.counters.idleSeconds[reason] = (b.counters.idleSeconds[reason] ?? 0) + ms / 1000; });
  }
  /**
   * One settled retrieval attempt, bucketed by ITS OWN time (the retrieval worker's event), never by when the surrounding cycle ended: a 10-minute
   * cycle spans several buckets. Counted globally and on the provider lane (bounded by the same lane cap; beyond it, OTHER_LANE).
   */
  attempt(e: { provider: string; outcome: "verified" | "retried" | "exhausted" | "terminal" | "unclassified"; atMs: number }): void {
    const c = this.bucket(this.startOf(e.atMs)).counters;
    if (e.outcome === "unclassified") { // a real operation whose outcome cannot be trusted: counted on its provider and globally, never as success or failure
      c.retrievalUnclassified = (c.retrievalUnclassified ?? 0) + 1;
      const u = this.lane(c, e.provider);
      if (u) u.unclassified = (u.unclassified ?? 0) + 1;
      return;
    }
    c.retrievalAttempts = (c.retrievalAttempts ?? 0) + 1;
    const field = { verified: "retrievalVerified", retried: "retrievalRetried", exhausted: "retrievalExhausted", terminal: "retrievalTerminal" } as const;
    c[field[e.outcome]] = (c[field[e.outcome]] ?? 0) + 1;
    const l = this.lane(c, e.provider);
    if (l) { l.attempts = (l.attempts ?? 0) + 1; l[e.outcome] = (l[e.outcome] ?? 0) + 1; }
  }
  /** Attempts an executor reported only as a total (no per-attempt event, so no time): unclassified, which makes the Error Rate unavailable for the range. */
  unclassifiedAttempts(n: number, atMs: number): void {
    if (!(n > 0)) return;
    const c = this.bucket(this.startOf(atMs)).counters;
    c.retrievalUnclassified = (c.retrievalUnclassified ?? 0) + n;
  }
  dequeued(group: WorkGroup, atMs: number): void { this.bucket(this.startOf(atMs)).counters.dequeued[group]++; }
  result(disposition: Disposition, atMs: number, extra: { postings?: number; paced?: boolean; lane?: string } = {}): void {
    const c = this.bucket(this.startOf(atMs)).counters;
    const l = this.lane(c, extra.lane);
    if (l) { l.results++; if (disposition === "error") l.errors++; }
    c.dispositions[disposition] = (c.dispositions[disposition] ?? 0) + 1;
    if (disposition === "error") c.errors++;
    if (extra.paced) c.pacedYields++;
    c.postingsExecuted += extra.postings ?? 0;
  }

  /**
   * Persists every bucket that has closed by `nowMs`. With `final`, the open bucket is persisted too (a partial row) and the
   * watched span ends. Never throws: a failed write is counted and the bucket is kept for the next flush.
   */
  flush(nowMs: number, final = false): Promise<void> {
    // Flushes are serialized: a slow write can never overlap the next timer tick (no double write, no lost bucket), and the
    // returned promise never rejects, so a timer's `void flush()` cannot raise an unhandled rejection in the scheduler.
    this.chain = this.chain.then(() => this.flushNow(nowMs, final)).catch(() => { this.flushErrors++; });
    return this.chain;
  }

  /**
   * Lifetime error count (history, never erased) kept apart from CURRENT health: `unresolvedError` is set by a failed write and
   * cleared when every failed generation has been retried successfully; `pendingBuckets` are the generations still not persisted.
   * Only unresolved state is a current failure.
   */
  diagnostics(): { lifetimeErrors: number; unresolvedError: string | null; pendingBuckets: string[] } {
    return { lifetimeErrors: this.flushErrors, unresolvedError: this.unresolvedError, pendingBuckets: this.retryQueue.map((q) => iso(q.start)) }; // failed generations only; an open bucket that is simply not due yet is not a failure
  }
  private unresolvedError: string | null = null;

  /** Detached generations whose write failed: retried first, with their ORIGINAL write id, so an ambiguous failure never double counts. */
  private readonly retryQueue: Array<{ start: number; b: Bucket }> = [];

  private async flushNow(nowMs: number, final: boolean): Promise<void> {
    this.accrueCoverage(nowMs);
    if (final) this.watchedSince = null;
    const gauges = this.opts.sampleGauges();
    const claimAt = this.opts.oldestClaimAt ? await this.opts.oldestClaimAt().catch(() => null) : null;
    // 1) generations whose earlier write failed, with their original ids
    const pending = this.retryQueue.splice(0, this.retryQueue.length);
    for (const item of pending) {
      if (!(await this.writeGeneration(item.start, item.b, nowMs, final, gauges, claimAt))) this.retryQueue.push(item);
    }
    if (this.retryQueue.length === 0) this.unresolvedError = null; // every earlier failure has been recovered
    // 2) buckets that are due. Snapshot-and-swap: the generation is DETACHED from the live map BEFORE any await, so busy/idle/result
    // arriving while the write is in flight land in a fresh generation of the same bucket and are never lost; workers never wait on I/O.
    for (const start of [...this.buckets.keys()].sort((a, c) => a - c)) {
      if (this.endOf(start) > nowMs && !final) continue;
      if (this.retryQueue.some((q) => q.start === start)) continue; // its first generation must land before a later delta can be applied
      const b = this.buckets.get(start)!;
      this.buckets.delete(start);
      if (!(await this.writeGeneration(start, b, nowMs, final, gauges, claimAt))) this.retryQueue.push({ start, b });
    }
    if (this.retryQueue.length === 0) this.unresolvedError = null;
  }

  /** Persists one detached generation. true = consumed (written, merged as a late delta, or deliberately dropped); false = retry it. */
  private async writeGeneration(start: number, b: Bucket, nowMs: number, final: boolean, gauges: ReturnType<CollectorOptions["sampleGauges"]>, claimAt: string | null): Promise<boolean> {
    const end = this.endOf(start);
    const windowS = (end - start) / 1000;
    const spans = unionSpans(b.spans.map(([a, z]) => [Math.floor(a / 1000), Math.ceil(z / 1000)] as [number, number]));
    const covered = Math.min(spanLength(spans), windowS);
    try {
      if (covered <= 0) {
        // Activity with no watched time of its own in this generation: a counter delta for a bucket a previous flush may already have
        // persisted. Whether that row exists is decided INSIDE the merge transaction; not applied = nobody observed it, dropped.
        const lateRow: MetricInterval = {
          schemaVersion: METRICS_SCHEMA_VERSION, bucketStartUtc: iso(start), bucketEndUtc: iso(end), windowSeconds: windowS, effectiveGranularity: this.granMs / 1000,
          source: "pool_collector", coverage: "partial", coveredSeconds: 0, gapReason: null, counters: roundCounters(b.counters), gauges: null,
        };
        await mergeInterval(this.db, lateRow, iso(nowMs), [], b.writeId, { lateDelta: true });
        return true;
      }
      const asOf = Math.min(end, nowMs);
      // Gauges are sampled at flush time. A closed bucket flushed late (> GAUGE_LAG_TOLERANCE_S after its end) cannot be given a claim
      // age as of its end: the live claim is not back-projected, the age is null (contract claimAgeSeconds()).
      const lagS = Math.max(0, Math.round((nowMs - end) / 1000));
      const age = lagS > GAUGE_LAG_TOLERANCE_S ? null : claimAgeSeconds(claimAt, iso(asOf));
      const g: IntervalGauges = { ...(this.opts.capacity ? { capacity: this.opts.capacity } : { poolSize: this.opts.poolSize ?? 0 }), ...gauges, oldestClaimAgeSeconds: age, sampleLagSeconds: final && end > nowMs ? 0 : lagS };
      const row: MetricInterval = {
        schemaVersion: METRICS_SCHEMA_VERSION, bucketStartUtc: iso(start), bucketEndUtc: iso(end), windowSeconds: windowS, effectiveGranularity: this.granMs / 1000,
        source: "pool_collector", coverage: covered >= windowS ? "observed" : "partial", coveredSeconds: covered, gapReason: null, counters: roundCounters(b.counters), gauges: g,
      };
      await mergeInterval(this.db, row, iso(nowMs), spans, b.writeId);
      return true;
    } catch (err) {
      this.flushErrors++;
      this.unresolvedError = err instanceof Error ? err.message : String(err);
      return false;
    }
  }
}

function roundCounters(c: IntervalCounters): IntervalCounters {
  const r = (n: number) => Math.round(n * 10) / 10;
  const idle: IntervalCounters["idleSeconds"] = {};
  for (const [k, v] of Object.entries(c.idleSeconds)) idle[k as IdleReason] = r(v ?? 0);
  return { ...c, ...(c.byLane ? { byLane: Object.fromEntries(Object.entries(c.byLane).map(([k, v]) => [k, { ...v, busySeconds: r(v.busySeconds) }])) } : {}), busySeconds: { execution: r(c.busySeconds.execution ?? 0), discovery: r(c.busySeconds.discovery ?? 0), heavy: r(c.busySeconds.heavy ?? 0), retry: r(c.busySeconds.retry ?? 0), maintenance: r(c.busySeconds.maintenance ?? 0) }, idleSeconds: idle };
}

function addCounters(a: IntervalCounters, b: IntervalCounters): IntervalCounters {
  const sum = (x: Record<string, number | undefined>, y: Record<string, number | undefined>) => {
    const out: Record<string, number> = {};
    for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) out[k] = (x[k] ?? 0) + (y[k] ?? 0);
    return out;
  };
  return {
    dequeued: sum(a.dequeued, b.dequeued) as IntervalCounters["dequeued"], busySeconds: sum(a.busySeconds, b.busySeconds) as IntervalCounters["busySeconds"],
    idleSeconds: sum(a.idleSeconds, b.idleSeconds), dispositions: sum(a.dispositions, b.dispositions), postingsExecuted: a.postingsExecuted + b.postingsExecuted,
    pacedYields: a.pacedYields + b.pacedYields, errors: a.errors + b.errors,
    // A row that predates the retrieval counters stays unknown when a delta is merged into it: adding a partial count would make it look complete.
    ...(a.retrievalAttempts === undefined || b.retrievalAttempts === undefined ? {} : {
      retrievalAttempts: a.retrievalAttempts + b.retrievalAttempts, retrievalVerified: (a.retrievalVerified ?? 0) + (b.retrievalVerified ?? 0),
      retrievalRetried: (a.retrievalRetried ?? 0) + (b.retrievalRetried ?? 0), retrievalExhausted: (a.retrievalExhausted ?? 0) + (b.retrievalExhausted ?? 0), retrievalTerminal: (a.retrievalTerminal ?? 0) + (b.retrievalTerminal ?? 0),
      retrievalUnclassified: (a.retrievalUnclassified ?? 0) + (b.retrievalUnclassified ?? 0),
    }),
    ...(a.byLane || b.byLane ? (() => { const m = mergeLanes(a.byLane ?? {}, b.byLane ?? {}); return { byLane: m.lanes, ...(m.overflow || a.laneOverflow || b.laneOverflow ? { laneOverflow: true } : {}) }; })() : {}),
  };
}

const LANE_RETRIEVAL = ["attempts", "verified", "retried", "exhausted", "terminal", "unclassified"] as const;
const newLane = (): LaneCounters => ({ results: 0, errors: 0, busySeconds: 0, attempts: 0, verified: 0, retried: 0, exhausted: 0, terminal: 0, unclassified: 0 });
function addLane(x: LaneCounters | undefined, y: LaneCounters | undefined): LaneCounters {
  const out: LaneCounters = { results: (x?.results ?? 0) + (y?.results ?? 0), errors: (x?.errors ?? 0) + (y?.errors ?? 0), busySeconds: (x?.busySeconds ?? 0) + (y?.busySeconds ?? 0) };
  // A lane entry that predates the retrieval counters (present, without them) keeps them unknown; an absent entry adds nothing.
  if ((x && x.attempts === undefined) || (y && y.attempts === undefined)) return out;
  for (const f of LANE_RETRIEVAL) out[f] = (x?.[f] ?? 0) + (y?.[f] ?? 0);
  return out;
}

function mergeLanes(a: NonNullable<IntervalCounters["byLane"]>, b: NonNullable<IntervalCounters["byLane"]>): { lanes: NonNullable<IntervalCounters["byLane"]>; overflow: boolean } {
  const out: NonNullable<IntervalCounters["byLane"]> = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) out[k] = addLane(a[k], b[k]);
  // Deterministic bound: keep the MAX busiest lanes (results desc, name asc); fold the rest into OTHER_LANE with their totals.
  const named = Object.keys(out).filter((k) => k !== OTHER_LANE).sort((x, y) => out[y]!.results - out[x]!.results || x.localeCompare(y));
  let overflow = OTHER_LANE in out;
  for (const k of named.slice(MAX_LANES_PER_BUCKET)) {
    out[OTHER_LANE] = addLane(out[OTHER_LANE], out[k]);
    delete out[k]; overflow = true;
  }
  return { lanes: out, overflow };
}

/** Union of [startSec, endSec] spans inside a bucket, sorted and merged. */
export function unionSpans(spans: Array<[number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const [a, z] of [...spans].sort((x, y) => x[0] - y[0])) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], z); else out.push([a, z]);
  }
  return out;
}
export const spanLength = (spans: Array<[number, number]>): number => spans.reduce((n, [a, z]) => n + (z - a), 0);

/**
 * Writes one interval. A bucket written twice (two passes in the same bucket, or a pass boundary inside it) is merged: counters
 * and covered seconds add up, gauges keep the latest sample. Covered seconds are capped at the window.
 */
export async function mergeInterval(db: DbDriver, row: MetricInterval, writtenAt: string, spans: Array<[number, number]> = [[0, row.coveredSeconds]], writeId?: string, opts: { lateDelta?: boolean } = {}): Promise<boolean> {
  // One transaction transaction: the read-merge-write is atomic, so two passes or two processes cannot interleave and
  // lose or duplicate counters.
  const sMs = Date.parse(row.bucketStartUtc), eMs = Date.parse(row.bucketEndUtc);
  if (Math.floor(sMs / HOUR_MS) !== Math.floor((eMs - 1) / HOUR_MS)) throw new Error("metric interval must not cross an hour boundary");
  return db.transaction(async (tx) => {
    // PostgreSQL transactions alone do not serialize a read-merge-upsert cycle. Lock this logical bucket for the
    // transaction so concurrent processes cannot both read the same predecessor and overwrite one another.
    await tx.query("SELECT pg_advisory_xact_lock(hashtext(?))", [`onboarding-metric:${row.bucketStartUtc}:${row.effectiveGranularity}`]);
    const existing = (await tx.query<{ counters: string | null; covered_spans: string | null; applied_writes: string | null; gauges: string | null }>(
      "SELECT counters, covered_spans, applied_writes, gauges FROM onboarding_metric_intervals WHERE bucket_start_utc = ? AND effective_granularity = ?", [row.bucketStartUtc, row.effectiveGranularity]))[0];
    const applied: string[] = existing?.applied_writes ? (JSON.parse(existing.applied_writes) as string[]) : [];
    if (writeId && applied.includes(writeId)) return true; // already applied: a retry of the same payload changes nothing
    if (opts.lateDelta && !existing?.counters) return false; // a late delta only augments a row that exists; decided INSIDE the transaction (no TOCTOU)
    let counters = row.counters!;
    let merged = unionSpans(spans);
    if (existing?.counters) {
      counters = addCounters(JSON.parse(existing.counters) as IntervalCounters, counters);
      // Covered time is the UNION of the watched spans, so two overlapping passes can never add up to more than was observed.
      merged = unionSpans([...(existing.covered_spans ? (JSON.parse(existing.covered_spans) as Array<[number, number]>) : []), ...merged]);
    }
    const covered = Math.min(spanLength(merged), row.windowSeconds);
    await tx.query(
      `INSERT INTO onboarding_metric_intervals (bucket_start_utc, effective_granularity, bucket_end_utc, window_seconds, schema_version, source, coverage, covered_seconds, covered_spans, applied_writes, gap_reason, counters, gauges, written_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,NULL,?,?,?)
       ON CONFLICT(bucket_start_utc, effective_granularity) DO UPDATE SET coverage = excluded.coverage, covered_seconds = excluded.covered_seconds, covered_spans = excluded.covered_spans, applied_writes = excluded.applied_writes, counters = excluded.counters, gauges = excluded.gauges, written_at = excluded.written_at`,
      [row.bucketStartUtc, row.effectiveGranularity, row.bucketEndUtc, row.windowSeconds, row.schemaVersion, row.source, covered >= row.windowSeconds ? "observed" : "partial", covered, JSON.stringify(merged), JSON.stringify(writeId ? [...applied, writeId] : applied), JSON.stringify(counters), opts.lateDelta ? existing!.gauges : JSON.stringify(row.gauges), writtenAt]);
    // durable dirty mark for the rollup, in the same transaction as the write (see migration v52)
    const hourStart = new Date(Math.floor(Date.parse(row.bucketStartUtc) / 3_600_000) * 3_600_000).toISOString();
    await tx.query("INSERT INTO onboarding_metric_dirty_hours (hour_start_utc, seq, marked_at) VALUES (?, 1, ?) ON CONFLICT(hour_start_utc) DO UPDATE SET seq = onboarding_metric_dirty_hours.seq + 1, marked_at = excluded.marked_at", [hourStart, writtenAt]);
    return true;
  });
}
