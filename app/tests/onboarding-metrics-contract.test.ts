// tests/onboarding-metrics-contract.test.ts — Task #724 (Story #716): the frozen v1 metric formulas and the canonical
// interval table (migration v47). Pure functions plus a throw-away DB; the operational DB is never opened.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import {
  METRICS_SCHEMA_VERSION, bucketStart, claimAgeSeconds, coverage, emptyCounters, errorRate, laneErrorRate, idleByReason, ratio, slotUtilization, validIntervalMinutes,
  type MetricInterval,
} from '../src/onboarding-metrics-contract.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const T0 = Date.parse('2026-10-15T12:00:00.000Z');
const iso = (s: number) => new Date(T0 + s * 1000).toISOString();
function interval(startS: number, over: Partial<MetricInterval> = {}, busy = 0, extra: Partial<ReturnType<typeof emptyCounters>> = {}): MetricInterval {
  const counters = { ...emptyCounters(), ...extra, busySeconds: { execution: busy, discovery: 0, maintenance: 0 } };
  return {
    schemaVersion: METRICS_SCHEMA_VERSION, bucketStartUtc: iso(startS), bucketEndUtc: iso(startS + 300), windowSeconds: 300, effectiveGranularity: 300, source: 'pool_collector',
    coverage: 'observed', coveredSeconds: 300, gapReason: null, counters,
    gauges: { poolSize: 2, activeExecution: 0, activeDiscovery: 0, eligibleExecutionDemand: 0, queueExecution: 0, queueDiscovery: 0, pacedHeldPostings: 0, pacedHeldLanes: 0, oldestClaimAgeSeconds: null },
    ...over,
  };
}
const gap = (startS: number): MetricInterval => interval(startS, { coverage: 'gap', coveredSeconds: 0, counters: null, gauges: null, gapReason: 'collector_not_running' });
const dir = mkdtempSync(join(tmpdir(), 'scope-metrics-contract-'));
try {
  console.log('\nformulas: parts reported, null never zero, gaps are unknown');
  const a = interval(0, {}, 300), b = interval(300, {}, 0);
  const u = slotUtilization([a, b]);
  check(u.numerator === 300 && u.denominator === 1200 && u.value === 0.25, 'Slot Utilization = occupied slot-seconds / (poolSize x covered seconds), parts reported');
  const withGap = slotUtilization([a, b, gap(600)]);
  check(withGap.denominator === 1200 && withGap.value === 0.25, 'a gap interval leaves the denominator instead of reading as idle');
  check(slotUtilization([gap(0)]).value === null && slotUtilization([]).value === null, 'no observed coverage gives null, not 0');
  const partial = interval(0, { coverage: 'partial', coveredSeconds: 100 }, 50);
  check(slotUtilization([partial]).denominator === 200, 'a partial interval uses its covered seconds, not the bucket window');
  check(slotUtilization([a], 'discovery').value === 0 && slotUtilization([a], 'execution').value === 0.5, 'legacy rows keep their historical aggregate-capacity denominator');

  const specialized = interval(0, {}, 0);
  specialized.gauges = { ...specialized.gauges!, capacity: { execution: 2, discovery: 4, heavy: 1, retry: 1 }, poolSize: undefined };
  specialized.counters!.busySeconds.execution = 300;
  specialized.counters!.busySeconds.discovery = 600;
  check(slotUtilization([specialized], 'execution').denominator === 600 && slotUtilization([specialized], 'execution').value === 0.5, 'Execution utilization uses the Execution class capacity only');
  check(slotUtilization([specialized], 'discovery').denominator === 1200 && slotUtilization([specialized], 'discovery').value === 0.5, 'Discovery utilization uses the Discovery class capacity only');
  check(slotUtilization([specialized]).denominator === 2400 && slotUtilization([specialized]).value === 0.375, 'total utilization uses the sum of specialized class maxima');

  const e = interval(0, {}, 0, { errors: 1, dispositions: { executed: 3, error: 1, not_due: 5, yielded_waiting: 9, claimed_elsewhere: 4, skipped: 7 }, retrievalAttempts: 4, retrievalVerified: 3 });
  const er = errorRate([e]);
  check(er.numerator === 1 && er.denominator === 4 && er.value === 0.25, 'Error Rate = (attempted - verified) / attempted from the retrieval cycle report; paced, refused, skipped, not_due and pool errors are not in it');
  const old = interval(0, {}, 0, { dispositions: { executed: 5, error: 1 } }); delete (old.counters as { retrievalAttempts?: number }).retrievalAttempts; delete (old.counters as { retrievalVerified?: number }).retrievalVerified;
  check(errorRate([old]).value === null, 'a row written before attempt counters existed is unknown (null), never a guessed rate');
  check(errorRate([interval(0)]).value === null, 'Error Rate is null when there were no attempts');
  const fresh = interval(300, {}, 0, { retrievalAttempts: 2, retrievalVerified: 2 });
  const mixed = errorRate([old, fresh]);
  check(mixed.value === null && mixed.unavailable === 'legacy_rows' && mixed.unknownSeconds === 300 && mixed.knownSeconds === 300, 'a range mixing a pre-counter row with a new one is UNAVAILABLE with coverage metadata, not the partial ratio of the new part');
  check(errorRate([fresh]).value === 0 && errorRate([fresh]).unavailable === null, 'an all-new range still has its ratio');
  const unclassifiedRow = interval(0, {}, 0, { retrievalAttempts: 1, retrievalVerified: 1, retrievalUnclassified: 2 });
  check(errorRate([fresh, unclassifiedRow]).unavailable === 'unclassified_attempts', 'unclassified attempts make the range unavailable too');
  const rolledLegacy = interval(0, {}, 0, { retrievalAttempts: 5, retrievalVerified: 5, retrievalUnknownSeconds: 1200 });
  check(errorRate([rolledLegacy]).unavailable === 'legacy_rows', 'an hourly rollup that contained pre-counter rows is unavailable');
  check(errorRate([fresh], 'discovery').unavailable === 'no_attempt_source_for_group' && errorRate([fresh], 'maintenance').value === null, 'retrieval attempts are Execution work: other groups have no attempt source and are unavailable, never recycled from pool dispositions');
  check(laneErrorRate([{ attempts: 4, verified: 3 }, { attempts: 1, verified: 0 }]).numerator === 2 && laneErrorRate([{ attempts: 4, verified: 3 }, { attempts: null, verified: null }]).unavailable === 'legacy_rows', 'per-lane Error Rate from lane-hour rows, unavailable when any row predates the counters');

  check(claimAgeSeconds(null, iso(0)) === null, 'Claim Age is null without an active claim');
  check(claimAgeSeconds(iso(-90), iso(0)) === 90, 'Claim Age = asOf - claimedAt');
  check(claimAgeSeconds(iso(10), iso(0)) === null, 'a claim newer than asOf is not aged negatively');

  const cov = coverage([a, gap(300)], iso(0), iso(900));
  check(cov.numerator === 300 && cov.denominator === 900, 'coverage = observed seconds / expected seconds; gap and missing bucket both lower it');
  const idle = idleByReason([interval(0, {}, 0, { idleSeconds: { queue_empty_work_in_flight: 60 } })]);
  check(idle.byReason.queue_empty_work_in_flight?.numerator === 60 && idle.capacitySeconds === 600, 'idle seconds by reason carry the observable capacity as denominator');
  check(ratio(5, 0).value === null, 'ratio with a zero denominator is null');

  check(bucketStart(new Date(T0 + 123_000)).toISOString() === iso(0) && bucketStart(new Date(T0 + 300_000)).toISOString() === iso(300), 'buckets are epoch-aligned to the granularity');
  check(validIntervalMinutes(5) && validIntervalMinutes(1) && validIntervalMinutes(60) && !validIntervalMinutes(0) && !validIntervalMinutes(61) && !validIntervalMinutes(2.5) && !validIntervalMinutes('5'), 'interval minutes are an integer 1..60');

  console.log('\ncanonical table: constraints and persistence across restart (migration v47)');
  const path = join(dir, 'm.db');
  let db = new DbDriver(path);
  const ins = (r: MetricInterval) => db.query(
    `INSERT INTO onboarding_metric_intervals (bucket_start_utc, effective_granularity, bucket_end_utc, window_seconds, schema_version, source, coverage, covered_seconds, gap_reason, counters, gauges, written_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [r.bucketStartUtc, r.effectiveGranularity, r.bucketEndUtc, r.windowSeconds, r.schemaVersion, r.source, r.coverage, r.coveredSeconds, r.gapReason, r.counters ? JSON.stringify(r.counters) : null, r.gauges ? JSON.stringify(r.gauges) : null, iso(400)]);
  await ins(a);
  await ins(gap(300));
  const rejects = async (fn: () => Promise<unknown>) => { try { await fn(); return false; } catch { return true; } };
  check(await rejects(() => ins(a)), 'a bucket cannot be written twice (primary key on bucket start + granularity)');
  check(await rejects(() => ins({ ...interval(600), counters: null })), 'an observed row without counters is rejected');
  check(await rejects(() => ins({ ...gap(900), counters: emptyCounters() })), 'a gap row cannot carry metrics');
  check(await rejects(() => ins({ ...interval(1200), effectiveGranularity: 5 })), 'granularity outside 60..3600 seconds is rejected');
  await db.close();

  db = new DbDriver(path);
  const rows = await db.query<{ bucket_start_utc: string; coverage: string; counters: string | null }>('SELECT bucket_start_utc, coverage, counters FROM onboarding_metric_intervals ORDER BY bucket_start_utc');
  check(rows.length === 2 && rows[0]!.coverage === 'observed' && JSON.parse(rows[0]!.counters!).busySeconds.execution === 300 && rows[1]!.coverage === 'gap' && rows[1]!.counters === null, 'rows, counters and the gap marker survive a restart');
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
