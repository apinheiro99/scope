// tests/onboarding-metrics-retention.test.ts — Task #729 (Story #720): hourly rollups, bounded GC, the coverage-segment contract
// and the distinct queue-age names. Storage-level fixtures on a throw-away DB; the operational DB is never opened.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { mergeInterval } from '../src/onboarding-metrics-collector.ts';
import { emptyCounters, MAX_LANES_PER_BUCKET, METRICS_SCHEMA_VERSION, type MetricInterval } from '../src/onboarding-metrics-contract.ts';
import { DEFAULT_RETENTION, backfillWindows, coverageSegments, gcMetrics, maintainMetrics, maintainMetricsIfDue, rollupHours, validateRetention } from '../src/onboarding-metrics-retention.ts';
import { queueAges } from '../src/onboarding-queue-age.ts';
import { backfillFromTrace } from '../src/onboarding-metrics-backfill.ts';
import { writeFileSync } from 'node:fs';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const NOW = '2026-10-16T12:30:00.000Z';
const NOWMS = Date.parse(NOW);
const iso = (ms: number) => new Date(ms).toISOString();
const hourAgo = (days: number) => iso(Math.floor((NOWMS - days * 86_400_000) / 3_600_000) * 3_600_000); // rollup rows are hour-aligned
const dir = mkdtempSync(join(tmpdir(), 'scope-metrics-retention-'));
const row = (startMs: number, over: Partial<MetricInterval> = {}, executed = 1, lane = 'greenhouse-api'): MetricInterval => {
  const counters = { ...emptyCounters(), dispositions: { executed }, byLane: { [lane]: { results: executed, errors: 0, busySeconds: 60 } }, busySeconds: { execution: 60, discovery: 0, maintenance: 0 } };
  return { schemaVersion: METRICS_SCHEMA_VERSION, bucketStartUtc: iso(startMs), bucketEndUtc: iso(startMs + 300_000), windowSeconds: 300, effectiveGranularity: 300, source: 'pool_collector', coverage: 'observed', coveredSeconds: 300, gapReason: null, counters,
    gauges: { poolSize: 4, activeExecution: 0, activeDiscovery: 0, eligibleExecutionDemand: 0, queueExecution: 0, queueDiscovery: 0, pacedHeldPostings: 0, pacedHeldLanes: 0, oldestClaimAgeSeconds: null }, ...over };
};
const put = (r: MetricInterval) => mergeInterval(db, r, NOW);
const count = async (t: string) => (await db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`))[0]!.n;
let db: DbDriver;
try {
  db = new DbDriver(join(dir, 'r.db'));
  console.log('\nretention policy validation');
  check(validateRetention(DEFAULT_RETENTION) === null, 'the approved defaults 30/60/90 are valid');
  check(validateRetention({ detailedDays: 0, hourlyDays: 60, laneDays: 90 }) !== null && validateRetention({ detailedDays: 40, hourlyDays: 30, laneDays: 90 }) !== null
    && validateRetention({ detailedDays: 30, hourlyDays: 60, laneDays: 366 }) !== null && validateRetention({ detailedDays: 1.5, hourlyDays: 60, laneDays: 90 }) !== null, 'zero, inverted, over-365 and non-integer policies are rejected');

  console.log('\nhourly rollups keep the covered seconds and reconcile with the intervals');
  const H = Date.parse('2026-10-16T09:00:00.000Z');
  for (let i = 0; i < 12; i++) await put(row(H + i * 300_000, i === 5 ? { coverage: 'partial', coveredSeconds: 100 } : {}, 2)); // hour 09: full, one partial bucket
  await put(row(H + 3_600_000, {}, 1)); // hour 10: a single bucket, the rest of the hour was never watched
  await put(row(Date.parse('2026-10-16T12:00:00.000Z'))); // current hour: must not be rolled yet
  const rolled = await rollupHours(db, NOW);
  check(rolled === 2, 'only closed hours are rolled up (the current hour is left alone)');
  const h09 = (await db.query<{ covered_seconds: number; source_buckets: number; counters: string }>('SELECT * FROM onboarding_metric_hourly WHERE hour_start_utc = ?', [iso(H)]))[0]!;
  check(h09.covered_seconds === 11 * 300 + 100 && h09.source_buckets === 12 && JSON.parse(h09.counters).dispositions.executed === 24, 'a rolled hour sums counters and covered seconds; the partial bucket is not read as a full one');
  const h10 = (await db.query<{ covered_seconds: number }>('SELECT * FROM onboarding_metric_hourly WHERE hour_start_utc = ?', [iso(H + 3_600_000)]))[0]!;
  check(h10.covered_seconds === 300, 'an hour that was barely watched stays at its covered seconds, not 3600 (unknown is not zero)');
  const lane = (await db.query<{ results: number; busy_seconds: number }>("SELECT * FROM onboarding_metric_lane_hourly WHERE hour_start_utc = ? AND lane = 'greenhouse-api'", [iso(H)]))[0]!;
  check(lane.results === 24 && lane.busy_seconds === 720, 'lane hourly rollup reconciles with the interval lane counters');
  await rollupHours(db, NOW);
  check(await count('onboarding_metric_hourly') === 2 && JSON.parse((await db.query<{ counters: string }>('SELECT counters FROM onboarding_metric_hourly WHERE hour_start_utc = ?', [iso(H)]))[0]!.counters).dispositions.executed === 24, 'rolling up again is idempotent');

  console.log('\nGC deletes only past-tier metric rows and never operational state');
  const old35 = NOWMS - 35 * 86_400_000;
  await put(row(Math.floor(old35 / 300_000) * 300_000, {}, 3, 'lever-api')); // detailed interval past 30 days, never rolled yet
  await db.query('INSERT INTO onboarding_metric_hourly (hour_start_utc, covered_seconds, source_buckets, pool_size_max, counters, written_at) VALUES (?,?,?,?,?,?)', [hourAgo(65), 3600, 12, 4, '{}', NOW]);
  await db.query('INSERT INTO onboarding_metric_lane_hourly (hour_start_utc, lane, results, errors, busy_seconds, written_at) VALUES (?,?,?,?,?,?)', [hourAgo(65), 'lever-api', 1, 0, 1, NOW]);
  await db.query('INSERT INTO onboarding_metric_lane_hour_coverage (hour_start_utc, covered_seconds, covered_spans, lane_overflow, written_at) VALUES (?,?,?,?,?)', [hourAgo(65), 3600, '[[0,3600]]', 0, NOW]);
  await db.query('INSERT INTO onboarding_metric_lane_hourly (hour_start_utc, lane, results, errors, busy_seconds, written_at) VALUES (?,?,?,?,?,?)', [hourAgo(95), 'old-lane', 1, 0, 1, NOW]);
  await db.query("INSERT INTO onboarding_lane_claims (provider, worker_id, claimed_at, expires_at) VALUES ('keep-me', 'w1', ?, ?)", [iso(NOWMS - 40 * 86_400_000), iso(NOWMS + 60_000)]);
  const pid = (await enrichPosting(db, { origin: 'ats', url: 'https://boards.greenhouse.io/acme/jobs/1', provider: 'x', company: 'Acme', title: 'R', snapshot: { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const } })).postingId!;
  await db.query('UPDATE retrieval_retries SET next_retry_at = ?, first_attempt_at = ?, created_at = ?, provider = ?, attempt_count = 1 WHERE posting_id = ?', [iso(NOWMS - 600_000), iso(NOWMS - 90 * 86_400_000), iso(NOWMS - 80 * 86_400_000), 'boards.greenhouse.io', pid]);
  const opBefore = [await count('retrieval_retries'), await count('onboarding_lane_claims'), await count('postings')];
  const r = await maintainMetrics(db, NOW);
  check(r.hoursRolled >= 1 && r.deleted.intervals === 1 && r.deleted.hourly === 1 && r.deleted.laneHourly === 1, 'maintenance rolls up, then deletes exactly one row per past tier');
  check((await db.query('SELECT 1 FROM onboarding_metric_hourly WHERE hour_start_utc = ?', [iso(Math.floor(old35 / 3_600_000) * 3_600_000)])).length === 1, 'an old interval was rolled into its hour BEFORE the detailed row was deleted');
  check(await count('onboarding_metric_intervals') === 14 && (await db.query("SELECT 1 FROM onboarding_metric_lane_hourly WHERE lane = 'old-lane'")).length === 0, 'recent intervals are kept; the lane row past 90 days is gone');
  check(opBefore.join() === [await count('retrieval_retries'), await count('onboarding_lane_claims'), await count('postings')].join(), 'pending operational state (retries, claims, postings) is untouched');
  let threw = false; try { await gcMetrics(db, NOW, { detailedDays: 90, hourlyDays: 60, laneDays: 30 }); } catch { threw = true; }
  check(threw, 'GC refuses an invalid policy instead of deleting by it');

  console.log('\ncoverage segments follow the retention availability contract');
  const from = iso(NOWMS - 100 * 86_400_000);
  const g = await coverageSegments(db, from, NOW, NOW);
  check(g[0]!.state === 'not_retained' && g[0]!.granularitySeconds === null && g.filter((s) => s.state === 'not_retained').length >= 1, 'beyond 90 days is not_retained (never a gap, never zero)');
  const gl = (await coverageSegments(db, iso(NOWMS - 70 * 86_400_000), iso(NOWMS - 61 * 86_400_000), NOW));
  check(gl.length === 1 && gl[0]!.state === 'not_retained', 'global slice between 60 and 90 days is not_retained: not rebuilt from lane rows');
  const ll = await coverageSegments(db, iso(NOWMS - 70 * 86_400_000), iso(NOWMS - 61 * 86_400_000), NOW, { lane: 'lever-api' });
  check(ll.some((s) => s.state === 'observed' && s.granularitySeconds === 3600) && ll.some((s) => s.state === 'gap'), 'lane slice in that zone is served from lane hourly rows: observed where a row exists, gap elsewhere');
  const none = await coverageSegments(db, iso(NOWMS - 70 * 86_400_000), iso(NOWMS - 61 * 86_400_000), NOW, { lane: 'never-seen-lane' });
  check(none.length === 1 && none[0]!.state === 'no_matching_rows', 'a lane with no rows is no_matching_rows, not a gap');
  const win = await coverageSegments(db, '2026-10-16T09:00:00.000Z', '2026-10-16T10:30:00.000Z', NOW);
  check(win[0]!.state === 'observed' && win[0]!.granularitySeconds === 300 && win.some((s) => s.state === 'gap' && s.fromUtc === '2026-10-16T10:05:00.000Z') && win[win.length - 1]!.toUtc === '2026-10-16T10:30:00.000Z', 'the detailed zone is 5-minute native: observed buckets, then an explicit gap where nothing was watched, merged into segments');

  console.log('\nqueue ages are named for the timestamp they come from');
  const a = (await queueAges(db, pid, NOW))!;
  check(a.firstSeenAt !== null && a.queuedAt === iso(NOWMS - 80 * 86_400_000) && a.firstAttemptAt === iso(NOWMS - 90 * 86_400_000), 'firstSeen, queuedAt and firstAttempt come from their own persisted columns');
  check(a.sinceQueuedSeconds === 80 * 86_400 && a.sinceFirstAttemptSeconds === 90 * 86_400 && a.sinceQueuedSeconds !== a.sinceFirstAttemptSeconds, 'each age is measured from its own timestamp, not from a shared one');
  check(a.eligibleSince === iso(NOWMS - 600_000) && a.waitingEligibleSeconds === 600, 'eligibleSince is the passed next_retry_at, and waiting is measured from it');
  check(a.stageSince === null && a.claimAgeSeconds === null && a.unavailable.stageSince.length > 0, 'stage age and posting claim age are null with the reason: nothing persisted to measure from');
  await db.query('UPDATE retrieval_retries SET next_retry_at = ? WHERE posting_id = ?', [iso(NOWMS + 600_000), pid]);
  check((await queueAges(db, pid, NOW))!.eligibleSince === null && (await queueAges(db, pid, NOW))!.waitingEligibleSeconds === null, 'a posting not yet due has no eligibleSince (it is not eligible, so no wait is reported)');
  check((await queueAges(db, 999999, NOW)) === null, 'an unknown posting has no ages');

  console.log('\ncoverage only claims what a row actually observed (GPT review of 6c0c897)');
  const P0 = Date.parse('2026-10-16T06:00:00.000Z'); // detailed zone, 5-min aligned
  await put(row(P0, { coverage: 'partial', coveredSeconds: 100 }, 1, 'p-lane'));
  await db.query("UPDATE onboarding_metric_intervals SET covered_spans = '[[0,100]]' WHERE bucket_start_utc = ?", [iso(P0)]);
  const pw = await coverageSegments(db, iso(P0), iso(P0 + 300_000), NOW);
  check(pw.length === 2 && pw[0]!.state === 'observed' && pw[0]!.toUtc === iso(P0 + 100_000) && pw[1]!.state === 'gap' && pw[1]!.fromUtc === iso(P0 + 100_000), 'a 100/300 partial bucket is observed only for its 100 watched seconds; the other 200 are an explicit gap');
  const H40 = Date.parse(hourAgo(40)); // hourly zone (30..60 days)
  await db.query('INSERT INTO onboarding_metric_hourly (hour_start_utc, covered_seconds, source_buckets, pool_size_max, counters, covered_spans, written_at) VALUES (?,?,?,?,?,?,?)', [iso(H40), 300, 1, 4, '{}', '[[0,300]]', NOW]);
  const hp = await coverageSegments(db, iso(H40), iso(H40 + 3_600_000), NOW);
  check(hp.length === 2 && hp[0]!.state === 'observed' && hp[0]!.toUtc === iso(H40 + 300_000) && hp[1]!.state === 'gap' && hp[1]!.fromUtc === iso(H40 + 300_000), 'a 300/3600 hourly row keeps WHERE it looked: 300 s observed + 3300 s explicit gap (contract vocabulary only, no partial state)');
  check(hp.every((s) => ['observed', 'gap', 'not_retained', 'no_matching_rows'].includes(s.state)), 'coverage segments never leave the approved four-state vocabulary');
  await db.query('INSERT INTO onboarding_metric_lane_hour_coverage (hour_start_utc, covered_seconds, covered_spans, lane_overflow, written_at) VALUES (?,?,?,?,?)', [iso(H40), 300, '[[0,300]]', 0, NOW]);
  await db.query('INSERT INTO onboarding_metric_lane_hourly (hour_start_utc, lane, results, errors, busy_seconds, written_at) VALUES (?,?,?,?,?,?)', [iso(H40), 'cov-lane', 1, 0, 1, NOW]);
  const lcov = await coverageSegments(db, iso(H40), iso(H40 + 3_600_000), NOW, { lane: 'cov-lane' });
  check(lcov.length === 2 && lcov[0]!.state === 'observed' && lcov[0]!.toUtc === iso(H40 + 300_000) && lcov[1]!.state === 'gap', 'a lane-hour created from a 300/3600 hour is observed for 300 s only, from the lane tier own coverage (global rows may already be GC\'d)');
  await db.query('INSERT INTO onboarding_metric_lane_hour_coverage (hour_start_utc, covered_seconds, covered_spans, lane_overflow, written_at) VALUES (?,?,?,?,?)', [iso(H40 + 3_600_000), 3600, '[[0,3600]]', 1, NOW]);
  const ov = await coverageSegments(db, iso(H40 + 3_600_000), iso(H40 + 7_200_000), NOW, { lane: 'cov-lane' });
  check(ov.length === 1 && ov[0]!.state === 'gap' && ov[0]!.reason === 'lane_not_itemized', 'an hour where lanes were folded into the other bucket reports an exact lane without a row as a gap with reason lane_not_itemized, never as a known zero');

  console.log('\ndifferent granularities are different observation windows: nothing is lost, nothing double counted');
  const G0 = Date.parse('2026-10-16T03:00:00.000Z');
  const withSpans = (r: MetricInterval, spans: string) => put(r).then(() => db.query('UPDATE onboarding_metric_intervals SET covered_spans = ? WHERE bucket_start_utc = ? AND effective_granularity = ?', [spans, r.bucketStartUtc, r.effectiveGranularity]));
  const oldFine = { ...row(G0, {}, 1, 'g-lane') }; // 5-minute collector watched 03:00-03:05, then was restarted with a 10-minute interval
  const newWide: MetricInterval = { ...row(G0, {}, 5, 'g-lane'), bucketEndUtc: iso(G0 + 600_000), windowSeconds: 600, effectiveGranularity: 600, coveredSeconds: 300 };
  await db.query('DELETE FROM onboarding_metric_intervals WHERE bucket_start_utc >= ? AND bucket_start_utc < ?', [iso(G0), iso(G0 + 3_600_000)]);
  await withSpans(oldFine, '[[0,300]]');
  await withSpans(newWide, '[[300,600]]');
  const gs = await coverageSegments(db, iso(G0), iso(G0 + 600_000), NOW);
  check(gs.length === 2 && gs.every((s) => s.state === 'observed') && gs[0]!.granularitySeconds === 300 && gs[1]!.granularitySeconds === 600 && gs[1]!.fromUtc === iso(G0 + 300_000), '03:05-03:10 (covered only by the 10-minute row) is NOT lost: both windows are observed, each at its own granularity, no false gap');
  await rollupHours(db, NOW);
  const h03 = JSON.parse((await db.query<{ counters: string }>('SELECT counters FROM onboarding_metric_hourly WHERE hour_start_utc = ?', [iso(G0)]))[0]!.counters).dispositions.executed;
  const h03c = (await db.query<{ covered_seconds: number }>('SELECT covered_seconds FROM onboarding_metric_hourly WHERE hour_start_utc = ?', [iso(G0)]))[0]!.covered_seconds;
  check(h03 === 6 && h03c === 600, 'rollup keeps the coarse row counters (1 + 5 = 6) and covers 600 s: the union of the two disjoint watched spans');
  await db.query('DELETE FROM onboarding_metric_intervals WHERE bucket_start_utc >= ? AND bucket_start_utc < ?', [iso(G0), iso(G0 + 3_600_000)]);
  await withSpans(oldFine, '[[0,300]]');
  await withSpans({ ...newWide, coveredSeconds: 600 }, '[[0,600]]'); // two collectors genuinely watched the same time
  await rollupHours(db, NOW);
  check((await db.query<{ covered_seconds: number }>('SELECT covered_seconds FROM onboarding_metric_hourly WHERE hour_start_utc = ?', [iso(G0)]))[0]!.covered_seconds === 600, 'genuinely overlapping watched time is counted once (union of spans), never summed');
  await put(row(G0 + 3_600_000 - 300_000, {}, 1, 'g-lane')); // a closed hour
  check((await coverageSegments(db, iso(G0), iso(G0 + 600_000), NOW)).length >= 1, 'coverage still reads after the overlap fixtures');

  console.log('\nnative = the finest retained resolution for each observed sub-range, whatever the row order');
  const F0 = Date.parse('2026-10-16T01:00:00.000Z');
  await db.query('DELETE FROM onboarding_metric_intervals WHERE bucket_start_utc >= ? AND bucket_start_utc < ?', [iso(F0), iso(F0 + 3_600_000)]);
  const wide2: MetricInterval = { ...row(F0, {}, 1, 'f-lane'), bucketEndUtc: iso(F0 + 600_000), windowSeconds: 600, effectiveGranularity: 600, coveredSeconds: 600 };
  await withSpans(wide2, '[[0,600]]'); // inserted first on purpose: the coarse row must not win the overlap
  await withSpans(row(F0, {}, 1, 'f-lane'), '[[0,300]]');
  const fs2 = await coverageSegments(db, iso(F0), iso(F0 + 600_000), NOW);
  check(fs2.length === 2 && fs2[0]!.granularitySeconds === 300 && fs2[0]!.toUtc === iso(F0 + 300_000) && fs2[1]!.granularitySeconds === 600 && fs2[1]!.fromUtc === iso(F0 + 300_000) && fs2.every((x) => x.state === 'observed'), 'true overlap is labelled with the finest granularity (300) and the coarse-only remainder keeps 600; adjacent granularities stay separate');

  console.log('\nlane itemization is tracked per span, not per hour');
  const M0 = Date.parse(hourAgo(41)); // an hour that will sit in the hourly zone
  await db.query('DELETE FROM onboarding_metric_intervals WHERE bucket_start_utc >= ? AND bucket_start_utc < ?', [iso(M0), iso(M0 + 3_600_000)]);
  const itemized = row(M0, {}, 2, 'lane-x'); // 00:00-00:05: lane-x itemized
  const folded = { ...row(M0 + 300_000, {}, 2, 'lane-other'), counters: { ...row(M0 + 300_000, {}, 2, 'lane-other').counters!, laneOverflow: true } } as MetricInterval; // 00:05-00:10: overflow, lane-x folded
  await withSpans(itemized, '[[0,300]]');
  await withSpans(folded, '[[0,300]]');
  await rollupHours(db, NOW);
  const mx = await coverageSegments(db, iso(M0), iso(M0 + 600_000), NOW, { lane: 'lane-x' });
  check(mx.length === 2 && mx[0]!.state === 'observed' && mx[0]!.toUtc === iso(M0 + 300_000) && mx[1]!.state === 'gap' && mx[1]!.reason === 'lane_not_itemized', 'a lane itemized in one span of the hour but folded in another is observed only where it was itemized; the folded span stays unknown (lane_not_itemized)');
  const mo = await coverageSegments(db, iso(M0), iso(M0 + 600_000), NOW, { lane: 'lane-other' });
  check(mo.length === 1 && mo[0]!.state === 'observed', 'a lane itemized in the overflow span itself is observed there (its own row exists)');

  console.log('\nmaintenance is due-based and bounded, not a full recomputation on every pass');
  await db.query("DELETE FROM onboarding_maintenance_ticks WHERE lane = 'metrics-retention'");
  const d1 = await maintainMetricsIfDue(db, NOW);
  const d2 = await maintainMetricsIfDue(db, iso(NOWMS + 2_000));
  const d3 = await maintainMetricsIfDue(db, iso(NOWMS + 60_000));
  const t1 = (await db.query<{ last_run_at: string }>("SELECT last_run_at FROM onboarding_maintenance_ticks WHERE lane = 'metrics-retention'"))[0]!;
  check(d1.ran === true && d2.ran === false && d3.ran === false && t1.last_run_at === NOW, 'the first run does the work; passes 2 s and 60 s later only read the tick and skip');
  const d4 = await maintainMetricsIfDue(db, iso(NOWMS + 3_700_000));
  check(d4.ran === true && d4.result!.hoursRolled >= 0, 'when the hour has passed the next run happens and records its evidence');
  const oldIv = Date.parse(hourAgo(10));
  await db.query('DELETE FROM onboarding_metric_hourly WHERE hour_start_utc = ?', [iso(oldIv)]);
  await put(row(oldIv, {}, 1, 'old-lane'));
  await rollupHours(db, NOW);
  await db.query("UPDATE onboarding_metric_hourly SET counters = '{\"sentinel\":1}' WHERE hour_start_utc = ?", [iso(oldIv)]);
  await rollupHours(db, NOW);
  const keep = (await db.query<{ counters: string }>('SELECT counters FROM onboarding_metric_hourly WHERE hour_start_utc = ?', [iso(oldIv)]))[0]!.counters;
  check(keep.includes('sentinel'), 'an already rolled hour with no new write is not recomputed (no evidence of change), while a closed hour with no hourly row is picked up');
  await db.query('ALTER TABLE onboarding_metric_hourly RENAME TO hourly_gone2');
  const attempt = (ms: number) => maintainMetricsIfDue(db, iso(NOWMS + ms)).then((r) => (r.ran ? 'ran' : 'skipped')).catch(() => 'failed');
  const a1 = await attempt(8_000_000); // due, hits the broken table: fails and records last_error
  const a2 = await attempt(8_000_010); // 10 s later: inside the retry window, must skip
  const a3 = await attempt(8_000_000 + 400_000); // past the 300 s retry window: tries again (fails again)
  const errTick = (await db.query<{ last_error: string | null }>("SELECT last_error FROM onboarding_maintenance_ticks WHERE lane = 'metrics-retention'"))[0]!;
  check(a1 === 'failed' && a2 === 'skipped' && a3 === 'failed' && errTick.last_error !== null, 'a failed run is retried after the short retry window, not on the very next pass, and its error stays visible');
  await db.query('ALTER TABLE hourly_gone2 RENAME TO onboarding_metric_hourly');

  console.log('\na late delta to an old hour is never left stale (durable dirty marks, any age)');
  const D0 = Date.parse(hourAgo(12)); // far older than any recency window
  await db.query('DELETE FROM onboarding_metric_intervals WHERE bucket_start_utc >= ? AND bucket_start_utc < ?', [iso(D0), iso(D0 + 3_600_000)]);
  await db.query('DELETE FROM onboarding_metric_hourly WHERE hour_start_utc = ?', [iso(D0)]);
  const dRow = row(D0, {}, 4, 'd-lane');
  await put(dRow);
  await rollupHours(db, NOW); // newer hours exist by now: H is far behind the newest hourly row
  const readH = async () => JSON.parse((await db.query<{ counters: string }>('SELECT counters FROM onboarding_metric_hourly WHERE hour_start_utc = ?', [iso(D0)]))[0]!.counters).dispositions.executed;
  const markOf = async () => (await db.query<{ seq: number }>('SELECT seq FROM onboarding_metric_dirty_hours WHERE hour_start_utc = ?', [iso(D0)]))[0]?.seq;
  check(await readH() === 4 && (await markOf()) === undefined, 'the hour is rolled once and its dirty mark cleared');
  const applied = await mergeInterval(db, { ...dRow, counters: { ...emptyCounters(), dispositions: { executed: 3 } } }, NOW, [], 'late-1', { lateDelta: true });
  check(applied === true && (await markOf()) === 1, 'a late delta applied to the already persisted bucket re-marks its hour');
  const changed = await rollupHours(db, NOW);
  check(changed === 1 && await readH() === 7 && (await markOf()) === undefined, 'the next maintenance recomputes that hour exactly once (4 + 3) and clears the mark, regardless of its age');
  check(await rollupHours(db, NOW) === 0 && await readH() === 7, 'nothing is recomputed again without a new write');
  check(await mergeInterval(db, { ...dRow, bucketStartUtc: iso(D0 + 600_000), bucketEndUtc: iso(D0 + 900_000) }, NOW, [], 'ghost', { lateDelta: true }) === false, 'a late delta is applied or dropped by the transaction itself: no row, not applied');
  for (let i = 0; i < 30; i++) await mergeInterval(db, { ...dRow, counters: { ...emptyCounters(), dispositions: { executed: 1 } } }, NOW, [], `many-${i}`, { lateDelta: true });
  const before30 = (await db.query<{ counters: string }>('SELECT counters FROM onboarding_metric_intervals WHERE bucket_start_utc = ?', [iso(D0)]))[0]!.counters;
  await mergeInterval(db, { ...dRow, counters: { ...emptyCounters(), dispositions: { executed: 1 } } }, NOW, [], 'many-0', { lateDelta: true }); // a delayed replay of the FIRST id, after 30 others
  check((await db.query<{ counters: string }>('SELECT counters FROM onboarding_metric_intervals WHERE bucket_start_utc = ?', [iso(D0)]))[0]!.counters === before30, 'write ids are kept for the whole bucket lifetime: replaying the first of 30+ ids changes nothing');
  await db.query('DELETE FROM onboarding_metric_intervals WHERE bucket_start_utc >= ? AND bucket_start_utc < ?', [iso(D0), iso(D0 + 3_600_000)]);
  await db.query('INSERT INTO onboarding_metric_dirty_hours (hour_start_utc, seq, marked_at) VALUES (?, 1, ?) ON CONFLICT(hour_start_utc) DO UPDATE SET seq=excluded.seq, marked_at=excluded.marked_at', [iso(D0), NOW]);
  await rollupHours(db, NOW);
  check(await readH() === 7 && (await markOf()) === undefined, 'a dirty hour whose detail was already GC\'d keeps its rollup and just clears the mark');

  console.log('\nre-rolling an hour replaces its lane projection and is atomic');
  const L0 = Date.parse(hourAgo(41)) + 7_200_000; // another hour in the hourly zone
  const manyLanes: Record<string, { results: number; errors: number; busySeconds: number }> = {};
  for (let i = 0; i < MAX_LANES_PER_BUCKET; i++) manyLanes[`l${String(i).padStart(3, '0')}`] = { results: 2, errors: 0, busySeconds: 1 };
  manyLanes['lane-x'] = { results: 1, errors: 0, busySeconds: 1 }; // the least busy lane, itemized in the first flush (201 lanes)
  const big: MetricInterval = { ...row(L0, {}, 1, 'l000'), counters: { ...emptyCounters(), dispositions: { executed: 1 }, byLane: manyLanes } };
  await mergeInterval(db, big, NOW, [[0, 300]], 'big-1');
  await rollupHours(db, NOW);
  const xRow = async () => (await db.query("SELECT 1 FROM onboarding_metric_lane_hourly WHERE hour_start_utc = ? AND lane = 'lane-x'", [iso(L0)])).length;
  const xSeg = () => coverageSegments(db, iso(L0), iso(L0 + 300_000), NOW, { lane: 'lane-x' });
  check(await xRow() === 1 && (await xSeg())[0]!.state === 'observed', 'lane-x is itemized in the first rollup');
  const busier: Record<string, { results: number; errors: number; busySeconds: number }> = { z1: { results: 9, errors: 0, busySeconds: 1 }, z2: { results: 9, errors: 0, busySeconds: 1 } };
  await mergeInterval(db, { ...big, counters: { ...emptyCounters(), dispositions: { executed: 1 }, byLane: busier } }, NOW, [], 'big-late', { lateDelta: true }); // folds the least busy lanes, lane-x among them
  // fault injection: the lane insert fails halfway through the re-roll
  await db.exec("CREATE OR REPLACE FUNCTION fail_lane_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.lane = 'z2' THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$");
  await db.exec("CREATE TRIGGER fail_lane BEFORE INSERT ON onboarding_metric_lane_hourly FOR EACH ROW EXECUTE FUNCTION fail_lane_insert()");
  let torn = false; try { await rollupHours(db, NOW); } catch { torn = true; }
  check(torn && await xRow() === 1 && (await db.query("SELECT 1 FROM onboarding_metric_lane_hourly WHERE hour_start_utc = ? AND lane = 'z1'", [iso(L0)])).length === 0, 'a failure in the middle of an hour re-roll leaves the previous COMPLETE hour intact (no half-old/half-new state)');
  await db.exec('DROP TRIGGER fail_lane ON onboarding_metric_lane_hourly');
  await db.exec('DROP FUNCTION fail_lane_insert()');
  await rollupHours(db, NOW);
  const xs = await xSeg();
  check(await xRow() === 0 && xs.length === 1 && xs[0]!.state === 'gap' && xs[0]!.reason === 'lane_not_itemized', 'after the retry the stale lane row of the folded lane is gone and its span reads lane_not_itemized, not observed');
  check((await db.query("SELECT 1 FROM onboarding_metric_lane_hourly WHERE hour_start_utc = ? AND lane = 'z1'", [iso(L0)])).length === 1 && (await db.query("SELECT 1 FROM onboarding_metric_lane_hour_coverage WHERE hour_start_utc = ?", [iso(L0)])).length === 1, 'the new lanes and the lane coverage row are in place');

  console.log('\na missing detailed interval never claims a resolution');
  const N0 = Date.parse('2026-10-16T04:00:00.000Z');
  await db.query('DELETE FROM onboarding_metric_intervals WHERE bucket_start_utc >= ? AND bucket_start_utc < ?', [iso(N0), iso(N0 + 3_600_000)]);
  const ten: MetricInterval = { ...row(N0, {}, 1, 'n-lane'), bucketEndUtc: iso(N0 + 600_000), windowSeconds: 600, effectiveGranularity: 600, coveredSeconds: 600 };
  await mergeInterval(db, ten, NOW, [[0, 600]], 'ten');
  const ng = await coverageSegments(db, iso(N0), iso(N0 + 1_800_000), NOW);
  check(ng[0]!.state === 'observed' && ng[0]!.granularitySeconds === 600 && ng[1]!.state === 'gap' && ng[1]!.granularitySeconds === null, 'with a 10-minute configuration the observed part says 600 and the missing time says null, never 300');

  console.log('\nGC deletes only rows whose WHOLE window is outside retention (fractional-hour cutoff)');
  const cutH = (days: number) => Math.floor((NOWMS - days * 86_400_000) / 3_600_000) * 3_600_000; // the hour containing the 12:30 cutoff
  const hrow = (h: number) => db.query('INSERT INTO onboarding_metric_hourly (hour_start_utc, covered_seconds, source_buckets, pool_size_max, counters, covered_spans, written_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(hour_start_utc) DO UPDATE SET covered_seconds=excluded.covered_seconds, source_buckets=excluded.source_buckets, pool_size_max=excluded.pool_size_max, counters=excluded.counters, covered_spans=excluded.covered_spans, written_at=excluded.written_at', [iso(h), 3600, 12, 4, '{}', '[[0,3600]]', NOW]);
  const lrow = async (h: number) => {
    await db.query('INSERT INTO onboarding_metric_lane_hourly (hour_start_utc, lane, results, errors, busy_seconds, itemized_spans, written_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(hour_start_utc,lane) DO UPDATE SET results=excluded.results, errors=excluded.errors, busy_seconds=excluded.busy_seconds, itemized_spans=excluded.itemized_spans, written_at=excluded.written_at', [iso(h), 'frac-lane', 1, 0, 1, '[[0,3600]]', NOW]);
    await db.query('INSERT INTO onboarding_metric_lane_hour_coverage (hour_start_utc, covered_seconds, covered_spans, lane_overflow, written_at) VALUES (?,?,?,?,?) ON CONFLICT(hour_start_utc) DO UPDATE SET covered_seconds=excluded.covered_seconds, covered_spans=excluded.covered_spans, lane_overflow=excluded.lane_overflow, written_at=excluded.written_at', [iso(h), 3600, '[[0,3600]]', 0, NOW]);
  };
  await hrow(cutH(60)); await hrow(cutH(60) - 3_600_000); await lrow(cutH(90)); await lrow(cutH(90) - 3_600_000);
  await gcMetrics(db, NOW);
  const has = async (t: string, h: number) => (await db.query(`SELECT 1 FROM ${t} WHERE hour_start_utc = ?`, [iso(h)])).length === 1;
  check(await has('onboarding_metric_hourly', cutH(60)) && !(await has('onboarding_metric_hourly', cutH(60) - 3_600_000)), 'global hourly: the hour straddling the 60-day cutoff is kept (its 12:30-13:00 part is still retained), the hour that ended before it is deleted');
  check(await has('onboarding_metric_lane_hourly', cutH(90)) && await has('onboarding_metric_lane_hour_coverage', cutH(90)) && !(await has('onboarding_metric_lane_hourly', cutH(90) - 3_600_000)) && !(await has('onboarding_metric_lane_hour_coverage', cutH(90) - 3_600_000)), 'lane tier: same boundary at 90 days for the lane rows and their coverage');
  const cut30 = NOWMS - 30 * 86_400_000;
  await db.query("INSERT INTO onboarding_metric_backfill (window_start_utc, window_seconds, source, counters, source_file, imported_at) VALUES (?,?,'trace_backfill','{}','f',?) ON CONFLICT DO NOTHING", [iso(cut30 - 1_800_000), 3600, NOW]);
  await db.query("INSERT INTO onboarding_metric_backfill (window_start_utc, window_seconds, source, counters, source_file, imported_at) VALUES (?,?,'trace_backfill','{}','f',?) ON CONFLICT DO NOTHING", [iso(cut30 - 7_200_000), 3600, NOW]);
  await maintainMetrics(db, NOW);
  const bfLeft = (await db.query<{ window_start_utc: string }>("SELECT window_start_utc FROM onboarding_metric_backfill WHERE window_start_utc IN (?, ?)", [iso(cut30 - 1_800_000), iso(cut30 - 7_200_000)])).map((r) => r.window_start_utc);
  check(bfLeft.length === 1 && bfLeft[0] === iso(cut30 - 1_800_000), 'a backfill window crossing the 30-day boundary is kept whole; one that ended before it is deleted');

  console.log('\nthe __other__ aggregate is observed in the hourly tier exactly as in the detailed tier');
  const O0 = Date.parse(hourAgo(43));
  const overflowRow: MetricInterval = { ...row(O0, {}, 2, 'a-lane'), counters: { ...emptyCounters(), dispositions: { executed: 2 }, byLane: { 'a-lane': { results: 1, errors: 0, busySeconds: 1 }, __other__: { results: 1, errors: 0, busySeconds: 1 } }, laneOverflow: true } };
  await mergeInterval(db, overflowRow, NOW, [[0, 300]], 'o-1');
  const O1 = Date.parse('2026-10-16T05:00:00.000Z'); // detailed zone
  await mergeInterval(db, { ...overflowRow, bucketStartUtc: iso(O1), bucketEndUtc: iso(O1 + 300_000) }, NOW, [[0, 300]], 'o-2');
  await rollupHours(db, NOW);
  const oh = await coverageSegments(db, iso(O0), iso(O0 + 300_000), NOW, { lane: '__other__' });
  const od = await coverageSegments(db, iso(O1), iso(O1 + 300_000), NOW, { lane: '__other__' });
  check(oh.length === 1 && oh[0]!.state === 'observed' && od.length === 1 && od[0]!.state === 'observed', '__other__ reads observed in both tiers (it aggregates the folded lanes without naming them)');
  const ox = await coverageSegments(db, iso(O0), iso(O0 + 300_000), NOW, { lane: 'folded-lane-x' });
  check(ox.length === 1 && ox[0]!.state === 'gap' && ox[0]!.reason === 'lane_not_itemized', 'while an exact lane that may have been folded stays lane_not_itemized');

  console.log('\nqueue age uses the canonical eligibility semantics');
  const tid = (await enrichPosting(db, { origin: 'ats', url: 'https://boards.greenhouse.io/acme/jobs/2', provider: 'x', company: 'Acme', title: 'T', snapshot: { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const } })).postingId!;
  await db.query("UPDATE retrieval_retries SET status = 'throttled', next_retry_at = ?, first_attempt_at = ?, provider = 'boards.greenhouse.io' WHERE posting_id = ?", [iso(NOWMS - 120_000), iso(NOWMS - 7_200_000), tid]);
  const ta = (await queueAges(db, tid, NOW))!;
  check(ta.eligibleSince === iso(NOWMS - 120_000) && ta.waitingEligibleSeconds === 120, 'a throttled posting is runnable like pending: eligible since its passed next_retry_at');
  let nullRejected = false;
  try { await db.query("UPDATE retrieval_retries SET next_retry_at = NULL WHERE posting_id = ?", [tid]); } catch { nullRejected = true; }
  check(nullRejected, 'the schema CHECK makes a pending/throttled row with NULL next_retry_at impossible, so there is no such due-by-NULL case to mis-report');

  console.log('\nthe optional backfill copies trace windows verbatim, marked, bounded and idempotent');
  const logs = join(dir, 'trace'); (await import('node:fs')).mkdirSync(logs);
  const ev = (o: object) => JSON.stringify(o);
  writeFileSync(join(logs, 'onboarding-trace-2026-10-14.jsonl'), [
    ev({ event: 'trace.interval.summary', metadata: { kind: 'interval', windowStart: '2026-10-14T10:00:00.000Z', windowSeconds: 3600, capacity: 3, occupancy: { busySeconds: { execution: 5, discovery: 100, maintenance: 0 }, idleSeconds: {} }, dispositions: { executed: 2 }, errors: 0 } }),
    ev({ event: 'trace.interval.summary', metadata: { kind: 'interval', windowSeconds: 3600 } }), // no window start: skipped, never guessed
    ev({ event: 'trace.item.result', metadata: {} }),
    ev({ event: 'log.truncated' }), 'not json',
  ].join('\n') + '\n');
  const bf = await backfillFromTrace(db, logs, ['2026-10-14'], NOW);
  check(bf.imported === 1 && bf.truncatedMarkers === 1 && bf.files.length === 1, 'one valid window imported, the window without a start skipped, the truncation marker counted');
  const bf2 = await backfillFromTrace(db, logs, ['2026-10-14'], NOW);
  check(bf2.imported === 0 && bf2.alreadyPresent === 1, 'running it again imports nothing (idempotent)');
  const brow = (await db.query<{ window_seconds: number; source: string }>('SELECT * FROM onboarding_metric_backfill'))[0]!;
  check(brow.window_seconds === 3600 && brow.source === 'trace_backfill' && (await db.query("SELECT 1 FROM onboarding_metric_hourly WHERE hour_start_utc = '2026-10-14T10:00:00.000Z'")).length === 0, 'the window stays verbatim and labelled trace_backfill; it is never rebuilt into the collector history');
  const bw = await backfillWindows(db, '2026-10-14T00:00:00.000Z', '2026-10-15T00:00:00.000Z');
  check(bw.length === 1 && bw[0]!.source === 'trace_backfill' && bw[0]!.windowSeconds === 3600, 'the marked backfill is readable through its own read model with the source label (Stories #717/#718 expose it)');
  check((await backfillWindows(db, '2026-10-16T00:00:00.000Z', '2026-10-17T00:00:00.000Z')).length === 0, 'a range with no backfilled window returns nothing (no invented rows)');
  let tooMany = false; try { await backfillFromTrace(db, logs, Array.from({ length: 15 }, (_, i) => `2026-09-${String(i + 1).padStart(2, '0')}`), NOW); } catch { tooMany = true; }
  check(tooMany, 'a backfill run is bounded to 14 days');

  console.log('\nmaintenance leaves visible evidence, including failure');
  await maintainMetrics(db, NOW);
  const tick = (await db.query<{ last_result: string | null; last_error: string | null }>("SELECT * FROM onboarding_maintenance_ticks WHERE lane = 'metrics-retention'"))[0]!;
  check(tick.last_error === null && JSON.parse(tick.last_result!).hoursRolled >= 0, 'a successful run records last_run_at and its result in onboarding_maintenance_ticks');
  await db.query('ALTER TABLE onboarding_metric_lane_hourly RENAME TO lane_hourly_gone');
  let failed = false; try { await maintainMetrics(db, NOW); } catch { failed = true; }
  const tick2 = (await db.query<{ last_error: string | null }>("SELECT last_error FROM onboarding_maintenance_ticks WHERE lane = 'metrics-retention'"))[0]!;
  check(failed && tick2.last_error !== null && tick2.last_error.length > 0, 'a failing run is rethrown AND recorded as last_error, never silent');
} finally {
  await db!.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}
