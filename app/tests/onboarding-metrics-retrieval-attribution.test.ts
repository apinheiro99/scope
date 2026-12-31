// tests/onboarding-metrics-retrieval-attribution.test.ts — Taiga SCOPE Task #729 / Story #716 (7th audit): retrieval attempts are attributed to the
// bucket they HAPPENED in (event time, not cycle completion), carried per provider lane through the hourly rollup (bounded, __other__), and a range
// mixing pre-counter rows with new ones has no Error Rate. Injected clocks, throw-away DB, no network.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { registerRetry, resolveRetry } from '../src/retrieval-retry-store.ts';
import { runRetryCycle, type RetryWorkerDeps } from '../src/retrieval-retry-worker.ts';
import type { LadderOutcome } from '../src/retrieval-ladder.ts';
import { MetricsCollector, mergeInterval } from '../src/onboarding-metrics-collector.ts';
import { rollupHours } from '../src/onboarding-metrics-rollup.ts';
import { MAX_LANES_PER_BUCKET, OTHER_LANE, emptyCounters, METRICS_SCHEMA_VERSION, errorRate, laneErrorRate, type MetricInterval } from '../src/onboarding-metrics-contract.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-metrics-attribution-'));
const T0 = Date.parse('2026-10-13T12:00:00.000Z'); // epoch-aligned to the hour and to 5 min
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const snapshot = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const gauge = () => ({ activeExecution: 0, activeDiscovery: 0, eligibleExecutionDemand: 0, queueExecution: 0, queueDiscovery: 0, pacedHeldPostings: 0, pacedHeldLanes: 0 });
const loadIntervals = async (db: DbDriver) => (await db.query<{ bucket_start_utc: string; counters: string }>('SELECT bucket_start_utc, counters FROM onboarding_metric_intervals ORDER BY bucket_start_utc')).map((r) => ({ at: r.bucket_start_utc, c: JSON.parse(r.counters) as ReturnType<typeof emptyCounters> }));
const outcome = (o: Partial<LadderOutcome> & Pick<LadderOutcome, 'outcome' | 'reason'>): LadderOutcome => ({ accepted: o.outcome === 'verified', stage: 'http', retrievalUrl: 'https://x.example/1', attempts: [], ...o });
const verifiedPage = { structured: true, titles: ['x'], textLength: 400, descriptionLength: 400, text: 'A real description of the job.', description: 'A real description of the job. '.repeat(10), descriptionSource: 'json-ld', company: 'Acme' };

try {
  console.log('\n1) a retrieval cycle that outlasts a 5-minute bucket puts each attempt in the bucket it settled in');
  const db = new DbDriver(join(dir, 'a.db'));
  let clock = T0 + 3.5 * MIN; // first attempt settles at 4:30 (bucket A), the next three at 5:30, 6:30, 7:30 (bucket B)
  const col = new MetricsCollector(db, { poolSize: 2, sampleGauges: gauge });
  col.begin(T0);
  const ids: number[] = [];
  for (let n = 0; n < 4; n++) {
    const r = await enrichPosting(db, { origin: 'ats', url: `https://boards.example.com/jobs/${n}`, provider: 'greenhouse-api', company: 'Acme', title: `Engineer ${n}`, snapshot });
    await resolveRetry(db, r.postingId!);
    await registerRetry(db, { postingId: r.postingId!, provider: 'boards.example.com', failureClass: 'rate_limited', httpStatus: 429, now: iso(clock - MIN) });
    ids.push(r.postingId!);
  }
  let call = 0;
  const deps: RetryWorkerDeps = {
    db, now: () => new Date(clock), random: () => 0.5, log: () => {}, onAttempt: (e) => col.attempt(e),
    retrieve: async () => { clock += MIN; call++; return call % 2 === 1 ? outcome({ outcome: 'verified', reason: 'title_match', page: verifiedPage }) : outcome({ outcome: 'unavailable', reason: 'request_failed', accepted: false }); },
  };
  const summary = await runRetryCycle(deps);
  await col.flush(clock + MIN, true);
  const rows = await loadIntervals(db);
  const A = rows.find((r) => r.at === iso(T0))?.c, B = rows.find((r) => r.at === iso(T0 + 5 * MIN))?.c;
  check(summary.attempted === 4 && summary.verified === 2, 'the cycle attempted 4 and verified 2 (its own summary is unchanged)');
  check(A?.retrievalAttempts === 1 && A?.retrievalVerified === 1, 'bucket A holds only the attempt that settled inside it');
  check(B?.retrievalAttempts === 3 && B?.retrievalVerified === 1 && (B?.retrievalRetried ?? 0) === 2, 'bucket B holds the three attempts that settled after the boundary, not the whole cycle');
  check(A?.byLane?.['boards.example.com']?.attempts === 1 && B?.byLane?.['boards.example.com']?.attempts === 3, 'each bucket carries its own attempts on the provider lane');
  check(errorRate(rows.map((r) => ({ schemaVersion: 1, bucketStartUtc: r.at, bucketEndUtc: iso(Date.parse(r.at) + 5 * MIN), windowSeconds: 300, effectiveGranularity: 300, source: 'pool_collector', coverage: 'observed', coveredSeconds: 300, gapReason: null, counters: r.c, gauges: null }) as MetricInterval)).numerator === 2, 'the Error Rate over both buckets still reconciles: 2 failed of 4');

  console.log('\n2) lane/provider counters survive the hourly rollup and the detailed GC (verified, retried, exhausted, terminal, __other__)');
  const col2 = new MetricsCollector(db, { poolSize: 2, sampleGauges: gauge });
  const H = T0 + 2 * 3_600_000; // a clean hour
  col2.begin(H);
  const ev = (provider: string, outcome: 'verified' | 'retried' | 'exhausted' | 'terminal', atMs: number) => col2.attempt({ provider, outcome, atMs });
  ev('a.example', 'verified', H + 1000); ev('a.example', 'verified', H + 2000); ev('a.example', 'retried', H + 3000); ev('a.example', 'exhausted', H + 4000); ev('a.example', 'terminal', H + 5000);
  ev('a.example', 'verified', H + 6 * MIN); // another bucket, same hour
  ev('b.example', 'retried', H + 7000);
  for (let i = 0; i < MAX_LANES_PER_BUCKET + 3; i++) ev(`many-${String(i).padStart(3, '0')}.example`, i % 2 === 0 ? 'verified' : 'terminal', H + 8000 + i);
  await col2.flush(H + 4000_000, true);
  check((await rollupHours(db, iso(H + 2 * 3_600_000))) >= 1, 'the closed hour is rolled up');
  const lh = new Map((await db.query<{ lane: string; a: number | null; v: number | null; r: number | null; e: number | null; t: number | null; u: number | null }>(
    'SELECT lane, retrieval_unclassified AS u, retrieval_attempts AS a, retrieval_verified AS v, retrieval_retried AS r, retrieval_exhausted AS e, retrieval_terminal AS t FROM onboarding_metric_lane_hourly WHERE hour_start_utc = ?', [iso(H)])).map((r) => [r.lane, r]));
  const la = lh.get('a.example')!;
  check(la.a === 6 && la.v === 3 && la.r === 1 && la.e === 1 && la.t === 1, 'provider a.example: 6 attempts = 3 verified + 1 retried + 1 exhausted + 1 terminal, summed over both buckets');
  check(lh.get('b.example')!.a === 1 && lh.get('b.example')!.r === 1, 'provider b.example keeps its own retried attempt');
  const other = lh.get(OTHER_LANE);
  check(!!other && (other!.a ?? 0) >= 3, 'lanes beyond the cap are folded into __other__ WITH their attempts (bounded, not dropped)');
  const total = [...lh.values()].reduce((n, r) => n + (r.a ?? 0), 0);
  check(total === 6 + 1 + MAX_LANES_PER_BUCKET + 3, 'every attempt is accounted for exactly once across the lane rows');
  const hourRow = JSON.parse((await db.query<{ counters: string }>('SELECT counters FROM onboarding_metric_hourly WHERE hour_start_utc = ?', [iso(H)]))[0]!.counters);
  check(hourRow.retrievalAttempts === total && hourRow.retrievalExhausted === 1 && (hourRow.retrievalTerminal ?? 0) >= 1, 'the global hourly row carries the same outcome split');
  check(laneErrorRate([{ attempts: la.a, verified: la.v, unclassified: la.u }]).numerator === 3 && laneErrorRate([{ attempts: la.a, verified: la.v, unclassified: la.u }]).denominator === 6, 'per-lane Error Rate after the rollup = 3 failed of 6, recoverable once the detail is gone');

  console.log('\n3) pre-counter rows: unknown, never zero, through the rollup and in mixed ranges');
  const H2 = H + 3_600_000;
  const legacy: MetricInterval = { schemaVersion: METRICS_SCHEMA_VERSION, bucketStartUtc: iso(H2), bucketEndUtc: iso(H2 + 5 * MIN), windowSeconds: 300, effectiveGranularity: 300, source: 'pool_collector', coverage: 'observed', coveredSeconds: 300, gapReason: null,
    counters: { ...emptyCounters(), dispositions: { executed: 2 }, byLane: { 'a.example': { results: 2, errors: 0, busySeconds: 10 } } }, gauges: { poolSize: 2, activeExecution: 0, activeDiscovery: 0, eligibleExecutionDemand: 0, queueExecution: 0, queueDiscovery: 0, pacedHeldPostings: 0, pacedHeldLanes: 0, oldestClaimAgeSeconds: null } };
  for (const k of ['retrievalAttempts', 'retrievalVerified', 'retrievalRetried', 'retrievalExhausted', 'retrievalTerminal', 'retrievalUnclassified'] as const) delete legacy.counters![k];
  const fresh: MetricInterval = { ...legacy, bucketStartUtc: iso(H2 + 5 * MIN), bucketEndUtc: iso(H2 + 10 * MIN), counters: { ...emptyCounters(), retrievalAttempts: 4, retrievalVerified: 4, byLane: { 'a.example': { results: 4, errors: 0, busySeconds: 10, attempts: 4, verified: 4, retried: 0, exhausted: 0, terminal: 0 } } } };
  check(errorRate([legacy, fresh]).value === null && errorRate([legacy, fresh]).unavailable === 'legacy_rows', 'mixed legacy + new detailed rows: Error Rate unavailable, not 0/4');
  await mergeInterval(db, legacy, iso(H2 + 20 * MIN)); await mergeInterval(db, fresh, iso(H2 + 20 * MIN));
  await rollupHours(db, iso(H2 + 2 * 3_600_000));
  const hr2 = (await db.query<{ counters: string }>('SELECT counters FROM onboarding_metric_hourly WHERE hour_start_utc = ?', [iso(H2)]))[0];
  const c2 = JSON.parse(hr2!.counters);
  check(c2.retrievalUnknownSeconds === 300, 'the rollup records how much of the hour came from rows that predate the counters');
  const hourAsInterval: MetricInterval = { ...fresh, bucketStartUtc: iso(H2), bucketEndUtc: iso(H2 + 3_600_000), windowSeconds: 3600, effectiveGranularity: 3600, coveredSeconds: 600, counters: c2 };
  const hr = errorRate([hourAsInterval]);
  check(hr.value === null && hr.unavailable === 'legacy_rows' && hr.unknownSeconds === 300 && hr.knownSeconds === 300, 'the rolled-up hour is unavailable, with EXACT metadata: 300 s unknown + 300 s known of the 600 s covered (not 600/0)');
  const lane2 = (await db.query<{ a: number | null; v: number | null }>('SELECT retrieval_attempts AS a, retrieval_verified AS v FROM onboarding_metric_lane_hourly WHERE hour_start_utc = ? AND lane = ?', [iso(H2), 'a.example']))[0];
  check(lane2 !== undefined && lane2.a === null && lane2.v === null, 'the lane-hour of that hour has NULL retrieval counters (unknown), not the partial 4/4');
  check(laneErrorRate([{ attempts: la.a, verified: la.v, unclassified: la.u }, { attempts: lane2!.a, verified: lane2!.v, unclassified: null }]).value === null, 'a lane range mixing a known and an unknown hour is unavailable');
  await db.close();

  console.log('\n4) failure and ownership paths: a real operation is never absent from its provider');
  const db4 = new DbDriver(join(dir, 'f.db'));
  const clock4 = T0 + 30 * MIN;
  const mkItem = async (host: string, n: number) => {
    const r = await enrichPosting(db4, { origin: 'ats', url: `https://${host}/jobs/${n}`, provider: 'greenhouse-api', company: 'Acme', title: `E${n}`, snapshot });
    await resolveRetry(db4, r.postingId!);
    await registerRetry(db4, { postingId: r.postingId!, provider: host, failureClass: 'rate_limited', httpStatus: 429, now: iso(clock4 - MIN) });
    return r.postingId!;
  };
  const events: Array<{ provider: string; outcome: string; atMs: number }> = [];
  const base = (retrieve: RetryWorkerDeps['retrieve'], extra: Partial<RetryWorkerDeps> = {}): RetryWorkerDeps => ({ db: db4, now: () => new Date(clock4), random: () => 0.5, log: () => {}, onAttempt: (e) => events.push(e), retrieve, ...extra });
  // (c) normal settlement: exactly one classified event
  await mkItem('ok.example', 1);
  await runRetryCycle(base(async () => outcome({ outcome: 'verified', reason: 'title_match', page: verifiedPage })));
  check(events.length === 1 && events[0]!.provider === 'ok.example' && events[0]!.outcome === 'verified' && events[0]!.atMs === clock4, '(c) a normally settled attempt emits exactly one classified event');
  // (a) the lease is lost between retrieve and settle: renewLease fails
  events.length = 0;
  const lostId = await mkItem('lost.example', 2);
  await runRetryCycle(base(async () => { await db4.query('UPDATE retrieval_retries SET lease_owner = ? WHERE posting_id = ?', ['someone-else', lostId]); return outcome({ outcome: 'verified', reason: 'title_match', page: verifiedPage }); }, { leaseOwner: 'me' }));
  check(events.length === 1 && events[0]!.provider === 'lost.example' && events[0]!.outcome === 'unclassified', '(a) retrieve returned but the lease was lost: the real operation is represented, provider-scoped, as unclassified');
  // (b) settlement throws after summary.attempted++
  events.length = 0;
  await mkItem('boom.example', 3);
  const summaryB = await runRetryCycle(base(async () => outcome({ outcome: 'verified', reason: 'title_match', page: verifiedPage }), { onVerified: async () => { throw new Error('disk full'); } }));
  check(summaryB.attempted === 1 && events.length === 1 && events[0]!.provider === 'boom.example' && events[0]!.outcome === 'unclassified', '(b) a settlement write throws after attempted++: ONE provider-scoped unclassified event, not a provider-less cycle-end fallback');
  // retrieve itself throws
  events.length = 0;
  await mkItem('throw.example', 4);
  await runRetryCycle(base(async () => { throw new Error('executor crashed'); }));
  const mine = events.filter((e) => e.provider === 'throw.example');
  check(mine.length === 1 && mine[0]!.outcome === 'unclassified', 'an executor that throws is provider-scoped unclassified, never silently zero');
  // an observability callback that throws never affects retrieval
  await mkItem('cb.example', 5);
  const sCb = await runRetryCycle(base(async () => outcome({ outcome: 'verified', reason: 'title_match', page: verifiedPage }), { onAttempt: () => { throw new Error('metrics down'); } }));
  check(sCb.lanes.find((l) => l.provider === 'cb.example')?.verified === 1, 'a throwing observability callback does not affect retrieval');

  console.log('\n5) lane unclassified: known + unclassified for one provider is unavailable, before and after GC, including __other__');
  const col5 = new MetricsCollector(db4, { poolSize: 2, sampleGauges: gauge });
  const H5 = T0 + 10 * 3_600_000;
  col5.begin(H5);
  const ev5 = (provider: string, o: 'verified' | 'retried' | 'unclassified', at: number) => col5.attempt({ provider, outcome: o, atMs: at });
  ev5('mix.example', 'verified', H5 + 1000); ev5('mix.example', 'verified', H5 + 2000); ev5('mix.example', 'unclassified', H5 + 3000); ev5('clean.example', 'verified', H5 + 4000);
  for (let i = 0; i < MAX_LANES_PER_BUCKET + 2; i++) ev5(`z-${String(i).padStart(3, '0')}.example`, i === MAX_LANES_PER_BUCKET + 1 ? 'unclassified' : 'verified', H5 + 5000 + i);
  await col5.flush(H5 + 3_000_000, true);
  const det = (await loadIntervals(db4)).find((r) => r.at === iso(H5))!.c;
  check(det.byLane!['mix.example']!.unclassified === 1 && (det.retrievalUnclassified ?? 0) === 2 && det.byLane![OTHER_LANE]!.unclassified === 1, 'detailed counters: the provider and the folded __other__ lane carry their unclassified operations');
  await rollupHours(db4, iso(H5 + 2 * 3_600_000));
  const lr = new Map((await db4.query<{ lane: string; a: number | null; v: number | null; u: number | null }>('SELECT lane, retrieval_attempts AS a, retrieval_verified AS v, retrieval_unclassified AS u FROM onboarding_metric_lane_hourly WHERE hour_start_utc = ?', [iso(H5)])).map((r) => [r.lane, r]));
  const rate = (l: string) => laneErrorRate([{ attempts: lr.get(l)!.a, verified: lr.get(l)!.v, unclassified: lr.get(l)!.u }]);
  check(rate('mix.example').value === null && rate('mix.example').unavailable === 'unclassified_attempts', 'after the rollup: mix.example (2 known + 1 unclassified) is unavailable, not 0/2');
  check(rate('clean.example').value === 0 && rate(OTHER_LANE).unavailable === 'unclassified_attempts', 'a clean lane keeps its rate; __other__ with an unclassified operation is unavailable');
  await db4.query('DELETE FROM onboarding_metric_intervals');
  check(rate('mix.example').unavailable === 'unclassified_attempts', 'and after the detailed GC the lane-hour still says unavailable');
  await db4.close();
} catch (e) {
  fail(`unexpected error: ${(e as Error).stack ?? e}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
