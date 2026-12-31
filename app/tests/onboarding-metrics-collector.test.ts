import { setOnboardingWorkerMaxima } from '../src/onboarding-worker-policy.ts';
// tests/onboarding-metrics-collector.test.ts — Task #725 (Story #716): the interval writer persists utilization, dispositions,
// idle reasons and coverage to the canonical table, survives a restart, treats unwatched time as unknown, never breaks the pool,
// and keeps persisting while the diagnostic trace file hits its cap (the cross-proof owed by Task #740).
// Throw-away DB and log dir; the operational DB is never opened.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { setOnboardingState } from './support/lane-state-fixture.ts';
import { runPoolPass } from '../src/onboarding-pool.ts';
import { MetricsCollector } from '../src/onboarding-metrics-collector.ts';
import { createLogger } from '../src/logger.ts';
import { slotUtilization, errorRate, MAX_LANES_PER_BUCKET, OTHER_LANE, emptyCounters, METRICS_SCHEMA_VERSION, type MetricInterval } from '../src/onboarding-metrics-contract.ts';
import { mergeInterval } from '../src/onboarding-metrics-collector.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-metrics-collector-'));
const savedDir = process.env.SCOPE_LOG_DIR, savedCap = process.env.SCOPE_LOG_MAX_FILE_BYTES;
const T0 = Date.parse('2026-10-15T12:00:00.000Z'); // epoch-aligned to 5 min
const iso0 = (ms: number) => new Date(ms).toISOString();
const ivl = (startMs: number): MetricInterval => ({ schemaVersion: METRICS_SCHEMA_VERSION, bucketStartUtc: iso0(startMs), bucketEndUtc: iso0(startMs + 300_000), windowSeconds: 300, effectiveGranularity: 300, source: 'pool_collector', coverage: 'partial', coveredSeconds: 0, gapReason: null, counters: emptyCounters(), gauges: { poolSize: 2, activeExecution: 0, activeDiscovery: 0, eligibleExecutionDemand: 0, queueExecution: 0, queueDiscovery: 0, pacedHeldPostings: 0, pacedHeldLanes: 0, oldestClaimAgeSeconds: null } });
const gaugeStub = () => ({ activeExecution: 1, activeDiscovery: 0, eligibleExecutionDemand: 4, queueExecution: 3, queueDiscovery: 0, pacedHeldPostings: 0, pacedHeldLanes: 0 });
const load = async (db: DbDriver) => (await db.query<{ bucket_start_utc: string; bucket_end_utc: string; window_seconds: number; effective_granularity: number; schema_version: number; source: string; coverage: MetricInterval['coverage']; covered_seconds: number; gap_reason: string | null; counters: string; gauges: string }>(
  'SELECT * FROM onboarding_metric_intervals ORDER BY bucket_start_utc')).map((r) => ({
  schemaVersion: r.schema_version, bucketStartUtc: r.bucket_start_utc, bucketEndUtc: r.bucket_end_utc, windowSeconds: r.window_seconds, effectiveGranularity: r.effective_granularity,
  source: r.source, coverage: r.coverage, coveredSeconds: r.covered_seconds, gapReason: r.gap_reason, counters: JSON.parse(r.counters), gauges: JSON.parse(r.gauges),
}) as MetricInterval);
try {
  console.log('\nthe collector writes epoch-aligned buckets at boundaries, not per event');
  const path = join(dir, 'c.db');
  let db = new DbDriver(path);
  const col = new MetricsCollector(db, { poolSize: 2, sampleGauges: gaugeStub, oldestClaimAt: async () => new Date(T0 + 240_000).toISOString() });
  col.begin(T0 + 60_000); // watching starts one minute into the first bucket
  col.busy('execution', T0 + 240_000, T0 + 360_000); // 60 s in bucket 1, 60 s in bucket 2: split across the boundary
  col.idle('queue_empty_work_in_flight', T0 + 100_000, T0 + 160_000);
  col.dequeued('execution', T0 + 240_000);
  col.result('executed', T0 + 360_000, { postings: 2 });
  col.result('error', T0 + 361_000);
  col.result('yielded_waiting', T0 + 362_000, { paced: true });
  col.attempt({ provider: 'x.example', outcome: 'verified', atMs: T0 + 363_000 }); // per-attempt events carry their own time
  col.attempt({ provider: 'x.example', outcome: 'verified', atMs: T0 + 363_500 });
  col.attempt({ provider: 'x.example', outcome: 'retried', atMs: T0 + 363_900 });
  col.unclassifiedAttempts(2, T0 + 364_000); // a total without per-attempt events cannot be placed in time: unclassified
  col.unclassifiedAttempts(0, T0 + 365_000); // nothing attempted: nothing recorded
  await col.flush(T0 + 301_000); // only bucket 1 has closed
  check((await load(db)).length === 1, 'only the closed bucket is written at a boundary; the open one stays in memory');
  await col.flush(T0 + 400_000, true); // pass ends inside bucket 2: the open bucket is written as partial
  let rows = await load(db);
  check(rows.length === 2, 'the final flush writes the open bucket as well');
  const [b1, b2] = rows as [MetricInterval, MetricInterval];
  check(b1.coverage === 'partial' && b1.coveredSeconds === 240, 'a bucket watched only partly is partial and records its own covered seconds');
  check(b2.coverage === 'partial' && b2.coveredSeconds === 100, 'the last bucket covers only the watched part before the pass ended');

  const fastDb = new DbDriver(join(dir, 'subsecond.db'));
  const fast = new MetricsCollector(fastDb, { granularitySeconds: 300, poolSize: 2, sampleGauges: gaugeStub });
  fast.begin(T0 + 1_000);
  fast.result('executed', T0 + 1_050);
  await fast.flush(T0 + 1_100, true);
  const fastRow = (await load(fastDb)).find((r) => r.bucketStartUtc === iso0(T0));
  check(!!fastRow && fastRow.coveredSeconds >= 1 && (fastRow.counters!.dispositions.executed ?? 0) === 1, 'a sub-second pass rounds observed coverage outward to one second so real counters are never dropped');
  await fastDb.close();
  check(b1.counters!.busySeconds.execution === 60 && b2.counters!.busySeconds.execution === 60, 'an item spanning a boundary is split between the two buckets');
  check(b1.counters!.idleSeconds.queue_empty_work_in_flight === 60 && b1.counters!.dequeued.execution === 1, 'idle seconds by reason and dequeued items are recorded');
  check(b2.counters!.dispositions.executed === 1 && b2.counters!.postingsExecuted === 2 && b2.counters!.errors === 1 && b2.counters!.pacedYields === 1, 'dispositions, postings, errors and paced yields land in the bucket of the event');
  check(b1.gauges!.poolSize === 2 && b1.gauges!.eligibleExecutionDemand === 4, 'gauges are sampled with the pool size');
  check(b1.gauges!.oldestClaimAgeSeconds === 60, 'claim age uses the persisted claimedAt and asOf = bucket end');
  check(b1.windowSeconds === 300 && b1.effectiveGranularity === 300 && b1.source === 'pool_collector' && b1.schemaVersion === 1, 'canonical interval fields are present');

  console.log('\nunwatched time is unknown, restart keeps history, formulas read the persisted rows');
  await db.close();
  db = new DbDriver(path);
  rows = await load(db);
  check(rows.length === 2 && rows[0]!.counters!.busySeconds.execution === 60, 'persisted intervals survive a restart');
  const u = slotUtilization(rows);
  check(u.numerator === 120 && u.denominator === 2 * (240 + 100) && u.value !== null, 'Slot Utilization uses covered seconds: the unwatched minute is not idle capacity');
  check(rows[1]!.counters!.retrievalAttempts === 3 && rows[1]!.counters!.retrievalVerified === 2 && rows[1]!.counters!.retrievalRetried === 1 && rows[1]!.counters!.retrievalUnclassified === 2 && rows[1]!.counters!.byLane!['x.example']!.attempts === 3, 'the attempts are recorded globally and per provider lane, unclassified ones separately');
  check(errorRate(rows).value === null && errorRate(rows).unavailable === 'unclassified_attempts' && errorRate([rows[0]!]).value === null, 'a range holding unclassified attempts has no Error Rate (unavailable with the reason), never a partial ratio');
  const col2 = new MetricsCollector(db, { poolSize: 2, sampleGauges: gaugeStub });
  col2.begin(T0 + 450_000);
  col2.busy('discovery', T0 + 450_000, T0 + 480_000);
  await col2.flush(T0 + 500_000, true);
  const rows2 = await load(db);
  check(rows2.length === 2 && rows2[1]!.counters!.busySeconds.discovery === 30 && rows2[1]!.counters!.busySeconds.execution === 60 && rows2[1]!.coveredSeconds === 150, 'a second pass in the same bucket merges: counters and covered seconds add up, capped at the window');
  const never = new MetricsCollector(db, { poolSize: 2, sampleGauges: gaugeStub });
  never.busy('execution', T0 + 900_000, T0 + 960_000); // activity with no watched time
  await never.flush(T0 + 1_300_000, true);
  check((await load(db)).length === 2, 'activity without watched time writes no row (missing data stays unknown, never zero)');

  console.log('\na failed write never reaches the scheduler');
  const broken = new DbDriver(join(dir, 'b.db'));
  await broken.close();
  const bad = new MetricsCollector(broken, { poolSize: 1, sampleGauges: gaugeStub });
  bad.begin(T0);
  bad.busy('execution', T0, T0 + 10_000);
  let threw = false;
  try { await bad.flush(T0 + 400_000, true); } catch { threw = true; }
  check(!threw && bad.flushErrors >= 1, 'a DB failure is counted, not thrown');
  await db.close();

  console.log('\ncoverage is the UNION of watched spans; merges are atomic; lanes beyond the cap are bounded, never dropped');
  const db4 = new DbDriver(join(dir, 'u.db'));
  const bucketStart = iso0(T0);
  const mk = (cover: [number, number][], extra: Partial<MetricInterval['counters'] & object> = {}) => ({ ...(() => { const r = ivl(T0); r.counters = { ...r.counters!, ...extra } as never; return r; })() });
  // two overlapping partial passes: [0,100] + [50,150] covers 150 s, not 200, and stays partial
  await mergeInterval(db4, mk([[0, 100]]), iso0(T0), [[0, 100]]);
  await mergeInterval(db4, mk([[50, 150]]), iso0(T0), [[50, 150]]);
  let uu = (await load(db4))[0]!;
  check(uu.coveredSeconds === 150 && uu.coverage === 'partial', 'two overlapping partial passes cover their union (150 s), not the sum, and stay partial');
  await mergeInterval(db4, mk([[100, 300]]), iso0(T0), [[100, 300]]);
  uu = (await load(db4))[0]!;
  check(uu.coveredSeconds === 300 && uu.coverage === 'observed', 'overlapping spans that together cover the whole window become observed');
  await db4.close();

  const shared = join(dir, 'x.db');
  const dbA = new DbDriver(shared);
  await dbA.close();
  const worker = join(dir, 'merge-worker.ts');
  writeFileSync(worker, `import { DbDriver } from ${JSON.stringify(join(process.cwd(), 'src/db/driver.ts'))};
import { mergeInterval } from ${JSON.stringify(join(process.cwd(), 'src/onboarding-metrics-collector.ts'))};
import { emptyCounters } from ${JSON.stringify(join(process.cwd(), 'src/onboarding-metrics-contract.ts'))};
const i = Number(process.argv[3]);
const db = new DbDriver(process.argv[2]);
const counters = { ...emptyCounters(), dispositions: { executed: 1 } };
const row = { schemaVersion: 1, bucketStartUtc: ${JSON.stringify(iso0(T0))}, bucketEndUtc: ${JSON.stringify(iso0(T0 + 300_000))}, windowSeconds: 300, effectiveGranularity: 300, source: 'pool_collector', coverage: 'partial', coveredSeconds: 40, gapReason: null, counters, gauges: { poolSize: 2, activeExecution: 0, activeDiscovery: 0, eligibleExecutionDemand: 0, queueExecution: 0, queueDiscovery: 0, pacedHeldPostings: 0, pacedHeldLanes: 0, oldestClaimAgeSeconds: null } };
for (let k = 0; k < 3; k++) await mergeInterval(db, row as never, new Date().toISOString(), [[i * 40, i * 40 + 40]], 'w' + i + '-' + k);
await db.close();
`);
  const procs = Array.from({ length: 5 }, (_, i) => new Promise<number>((done) => { const c = spawn(process.execPath, [worker, shared, String(i)], { stdio: 'ignore' }); c.on('close', (code) => done(code ?? 1)); }));
  const codes = await Promise.all(procs);
  const dbX = new DbDriver(shared);
  const x = (await load(dbX))[0]!;
  check(codes.every((c) => c === 0) && x.counters!.dispositions.executed === 15 && x.coveredSeconds === 200, 'five processes merging concurrently into one bucket lose nothing and double nothing (atomic across processes); coverage is the union of their spans');
  await dbX.close();

  const dbI = new DbDriver(join(dir, 'i.db'));
  const payload = mk([[0, 100]], { dispositions: { executed: 2 } } as never);
  await mergeInterval(dbI, payload, iso0(T0), [[0, 100]], 'same-write');
  await mergeInterval(dbI, payload, iso0(T0), [[0, 100]], 'same-write'); // an ambiguous failure retried with the same write id
  await mergeInterval(dbI, payload, iso0(T0), [[100, 200]], 'another-write');
  const ix = (await load(dbI))[0]!;
  check(ix.counters!.dispositions.executed === 4 && ix.coveredSeconds === 200, 'the same write id applied twice counts once; a different write id still adds');
  const idem = new MetricsCollector(dbI, { poolSize: 2, sampleGauges: gaugeStub });
  idem.begin(T0 + 600_000);
  idem.result('executed', T0 + 610_000, { lane: 'idem-lane' });
  let failOnce = true;
  const flaky = { transaction: async (fn: never) => { const r = await dbI.transaction(fn); if (failOnce) { failOnce = false; throw new Error('commit acknowledged lost'); } return r; }, query: (...a: never[]) => (dbI.query as never as (...x: never[]) => unknown)(...a) } as unknown as DbDriver;
  const retryCol = new MetricsCollector(flaky, { poolSize: 2, sampleGauges: gaugeStub });
  retryCol.begin(T0 + 900_000);
  retryCol.result('executed', T0 + 910_000);
  await retryCol.flush(T0 + 1_300_000); // write commits but the acknowledgement is lost: the collector keeps the bucket
  await retryCol.flush(T0 + 1_301_000); // and retries the same payload
  const rows3 = (await load(dbI)).filter((r) => r.bucketStartUtc === iso0(T0 + 900_000));
  check(retryCol.flushErrors === 1 && rows3.length === 1 && rows3[0]!.counters!.dispositions.executed === 1, 'a flush whose commit was applied but whose acknowledgement was lost is retried with the same write id and counted once');
  await dbI.close();

  const dbL = new DbDriver(join(dir, 'l.db'));
  const lc = new MetricsCollector(dbL, { poolSize: 2, sampleGauges: gaugeStub });
  lc.begin(T0);
  for (let i = 0; i < MAX_LANES_PER_BUCKET + 30; i++) lc.result('executed', T0 + 1000, { lane: `lane-${String(i).padStart(3, '0')}` });
  await lc.flush(T0 + 301_000);
  const lr = (await load(dbL))[0]!;
  const lanes = lr.counters!.byLane!;
  const total = Object.values(lanes).reduce((n, v) => n + v.results, 0);
  check(Object.keys(lanes).length === MAX_LANES_PER_BUCKET + 1 && OTHER_LANE in lanes && lanes[OTHER_LANE]!.results === 30 && lr.counters!.laneOverflow === true && total === MAX_LANES_PER_BUCKET + 30, 'lanes beyond the cap are folded into an explicit other bucket with the overflow flag; lane totals still equal every result');
  const lc2 = new MetricsCollector(dbL, { poolSize: 2, sampleGauges: gaugeStub });
  lc2.begin(T0 + 100_000);
  for (let i = 0; i < MAX_LANES_PER_BUCKET + 10; i++) lc2.result('executed', T0 + 200_000, { lane: `second-${String(i).padStart(3, '0')}` });
  await lc2.flush(T0 + 301_000);
  const m = (await load(dbL))[0]!.counters!;
  const mTotal = Object.values(m.byLane!).reduce((n, v) => n + v.results, 0);
  check(Object.keys(m.byLane!).length <= MAX_LANES_PER_BUCKET + 1 && m.laneOverflow === true && mTotal === 2 * MAX_LANES_PER_BUCKET + 40 && m.dispositions.executed === 2 * MAX_LANES_PER_BUCKET + 40, 'a multi-pass merge of disjoint lane sets stays bounded and keeps every result accounted for (lane total = global total)');
  await dbL.close();

  console.log('\nlate busy/idle after a timer flush are merged into the already persisted row');
  const dbLate = new DbDriver(join(dir, 'late.db'));
  const lg = () => ({ ...gaugeStub(), activeExecution: 7 });
  const lcol = new MetricsCollector(dbLate, { poolSize: 2, sampleGauges: lg });
  lcol.begin(T0);
  lcol.result('executed', T0 + 10_000);
  await lcol.flush(T0 + 301_000); // the timer closes and persists bucket 0 while a worker (started at +240 s) is still running
  const first = (await load(dbLate))[0]!;
  lcol.busy('execution', T0 + 240_000, T0 + 360_000); // the worker finishes: 60 s in the already-flushed bucket 0, 60 s in bucket 1
  lcol.idle('no_dequeueable_item', T0 + 250_000, T0 + 280_000);
  await lcol.flush(T0 + 400_000, true);
  const afterLate = await load(dbLate);
  const b0 = afterLate.find((r) => r.bucketStartUtc === iso0(T0))!;
  check(b0.counters!.busySeconds.execution === 60 && b0.counters!.idleSeconds.no_dequeueable_item === 30 && b0.counters!.dispositions.executed === 1, 'the persisted bucket gains the late 60 s busy and 30 s idle without losing what it already had');
  check(b0.coveredSeconds === first.coveredSeconds && b0.coverage === 'observed' && JSON.stringify(b0.gauges) === JSON.stringify(first.gauges), 'its coverage, spans and gauges are unchanged by a late counter delta');
  check(afterLate.find((r) => r.bucketStartUtc === iso0(T0 + 300_000))!.counters!.busySeconds.execution === 60, 'the part after the boundary lands in the next bucket');
  const ghost = new MetricsCollector(dbLate, { poolSize: 2, sampleGauges: gaugeStub });
  ghost.busy('execution', T0 + 900_000, T0 + 960_000); // activity in a bucket that was never observed or persisted
  await ghost.flush(T0 + 1_300_000, true);
  check(!(await load(dbLate)).some((r) => r.bucketStartUtc === iso0(T0 + 900_000)), 'true activity with no observed row is still dropped, never invented');
  await dbLate.close();

  console.log('\nevents arriving DURING an in-flight flush are never lost (snapshot-and-swap)');
  const dbF = new DbDriver(join(dir, 'inflight.db'));
  let release!: () => void;
  const mkGate = () => new Promise<void>((ok) => { release = ok; });
  let gate = mkGate();
  let ackLostOnce = false;
  const slowDb = { query: (...a: never[]) => (dbF.query as never as (...x: never[]) => unknown)(...a), transaction: async (fn: never) => { await gate; const r = await dbF.transaction(fn); if (ackLostOnce) { ackLostOnce = false; throw new Error('ack lost'); } return r; } } as unknown as DbDriver;
  const tick = () => new Promise<void>((ok) => setImmediate(ok));
  const fc = new MetricsCollector(slowDb, { poolSize: 2, sampleGauges: gaugeStub });
  fc.begin(T0);
  fc.result('executed', T0 + 10_000);
  fc.busy('execution', T0, T0 + 100_000);
  const inflight = fc.flush(T0 + 301_000); // closes bucket 0; the DB write is now blocked on the gate
  await tick(); await tick();
  fc.result('executed', T0 + 20_000, { postings: 1 }); // same bucket, while the write is in flight
  fc.busy('execution', T0 + 240_000, T0 + 360_000); // spans the closing bucket and the next one
  fc.idle('no_dequeueable_item', T0 + 250_000, T0 + 280_000);
  release();
  await inflight;
  await fc.flush(T0 + 400_000, true);
  const fr = await load(dbF);
  const f0 = fr.find((r) => r.bucketStartUtc === iso0(T0))!, f1 = fr.find((r) => r.bucketStartUtc === iso0(T0 + 300_000))!;
  check(f0.counters!.dispositions.executed === 2 && f0.counters!.postingsExecuted === 1 && f0.counters!.busySeconds.execution === 160 && f0.counters!.idleSeconds.no_dequeueable_item === 30, 'same-bucket and boundary-spanning events that arrived during the in-flight write are all persisted exactly once');
  check(f1.counters!.busySeconds.execution === 60 && f0.coveredSeconds === 300 && f0.coverage === 'observed' && f0.gauges!.poolSize === 2, 'the next bucket gets its part and coverage/gauges of the first generation stay correct');
  check((await dbF.query<{ seq: number }>('SELECT seq FROM onboarding_metric_dirty_hours'))[0]!.seq >= 2, 'both generations marked the hour dirty (the rollup will see the late one)');
  // a failed (ack lost) in-flight write: the detached generation is retried with its original write id while a fresh one collects deltas
  gate = mkGate(); release();
  ackLostOnce = true;
  const fc2 = new MetricsCollector(slowDb, { poolSize: 2, sampleGauges: gaugeStub });
  fc2.begin(T0 + 3_600_000);
  fc2.result('executed', T0 + 3_600_000 + 5_000);
  await fc2.flush(T0 + 3_600_000 + 301_000); // commits, then the acknowledgement is lost: generation 1 goes to the retry queue
  fc2.result('executed', T0 + 3_600_000 + 40_000); // a delta that arrives after the failed flush
  await fc2.flush(T0 + 3_600_000 + 302_000); // retries generation 1 (same id: applied once), then applies the fresh delta
  await fc2.flush(T0 + 3_600_000 + 400_000, true);
  const fr2 = (await load(dbF)).find((r) => r.bucketStartUtc === iso0(T0 + 3_600_000))!;
  check(fc2.flushErrors === 1 && fr2.counters!.dispositions.executed === 2, 'a write whose acknowledgement was lost is retried with its original id (no double count) and the delta that arrived meanwhile is still applied once');
  await dbF.close();

  console.log('\nany interval 1..60 minutes: a bucket never crosses an hour boundary');
  const db7 = new DbDriver(join(dir, 'h7.db'));
  const H12 = Date.parse('2026-10-15T12:00:00.000Z');
  const c7 = new MetricsCollector(db7, { poolSize: 2, sampleGauges: gaugeStub, granularitySeconds: 420 }); // 7 minutes does not divide 60
  c7.begin(H12 + 53 * 60_000);
  c7.busy('execution', H12 + 55 * 60_000, H12 + 65 * 60_000); // 12:55 -> 13:05 crosses the hour
  c7.result('executed', H12 + 59 * 60_000 + 30_000);
  c7.result('executed', H12 + 61 * 60_000);
  await c7.flush(H12 + 69 * 60_000, true);
  const r7 = await load(db7);
  const crossing = r7.filter((r) => Math.floor(Date.parse(r.bucketStartUtc) / 3_600_000) !== Math.floor((Date.parse(r.bucketEndUtc) - 1) / 3_600_000));
  check(r7.length >= 3 && crossing.length === 0 && r7.every((r) => r.effectiveGranularity === 420 && r.windowSeconds <= 420), 'a 7-minute collector never writes a row that crosses an hour: the bucket at the boundary is cut short');
  const before = r7.filter((r) => Date.parse(r.bucketEndUtc) <= H12 + 3_600_000);
  const after = r7.filter((r) => Date.parse(r.bucketStartUtc) >= H12 + 3_600_000);
  const busyB = before.reduce((n, r) => n + r.counters!.busySeconds.execution, 0), busyA = after.reduce((n, r) => n + r.counters!.busySeconds.execution, 0);
  check(Math.round(busyB) === 300 && Math.round(busyA) === 300 && before.reduce((n, r) => n + (r.counters!.dispositions.executed ?? 0), 0) === 1 && after.reduce((n, r) => n + (r.counters!.dispositions.executed ?? 0), 0) === 1, 'busy seconds and events are attributed to the hour they happened in (300 s + 300 s, one result each side)');
  const badCross = { ...ivl(H12 + 3_600_000 - 120_000), bucketEndUtc: iso0(H12 + 3_600_000 + 180_000), windowSeconds: 300 };
  let rejectedCross = false; try { await mergeInterval(db7, { ...badCross, counters: emptyCounters() }, iso0(H12), [[0, 300]]); } catch { rejectedCross = true; }
  check(rejectedCross, 'the writer refuses an interval that crosses an hour boundary');
  await db7.close();

  console.log('\nhistorical claim age is never back-projected');
  const dbC = new DbDriver(join(dir, 'c2.db'));
  const claimedLate = new Date(T0 + 330_000).toISOString(); // the live claim started AFTER bucket 0 ended
  const cc = new MetricsCollector(dbC, { poolSize: 2, sampleGauges: gaugeStub, oldestClaimAt: async () => claimedLate });
  cc.begin(T0);
  cc.busy('execution', T0, T0 + 10_000);
  await cc.flush(T0 + 301_000); // flushed on time, but the claim is newer than the bucket end
  let cr = (await load(dbC))[0]!;
  check(cr.gauges!.oldestClaimAgeSeconds === null && cr.gauges!.sampleLagSeconds === 1, 'a claim that started after the bucket end gives null, not 0, and the gauge sample lag is recorded');
  const late = new MetricsCollector(dbC, { poolSize: 2, sampleGauges: gaugeStub, oldestClaimAt: async () => new Date(T0 + 400_000).toISOString() });
  late.begin(T0 + 300_000);
  late.busy('execution', T0 + 300_000, T0 + 310_000);
  await late.flush(T0 + 900_000); // flushed 5 minutes after the bucket closed: the live claim cannot describe the bucket end
  const lr2 = (await load(dbC)).find((r) => r.bucketStartUtc === iso0(T0 + 300_000))!;
  check(lr2.gauges!.oldestClaimAgeSeconds === null && lr2.gauges!.sampleLagSeconds! >= 300, 'a late flush is flagged by sampleLagSeconds and carries no claim age');
  await dbC.close();

  console.log('\nfault injection: overlapping flushes serialize, nothing rejects');
  const db3 = new DbDriver(join(dir, 'f.db'));
  const slow = { query: async (sql: string, params?: never[]) => { await new Promise((ok) => setTimeout(ok, 40)); return db3.query(sql, params); }, transaction: async (fn: never) => { await new Promise((ok) => setTimeout(ok, 40)); return db3.transaction(fn); } } as unknown as DbDriver;
  const sc = new MetricsCollector(slow, { poolSize: 2, sampleGauges: gaugeStub });
  sc.begin(T0);
  sc.busy('execution', T0, T0 + 60_000);
  sc.result('executed', T0 + 1000, { postings: 1 });
  await Promise.all([sc.flush(T0 + 301_000), sc.flush(T0 + 302_000), sc.flush(T0 + 303_000), sc.flush(T0 + 304_000, true)]);
  const frows = await load(db3);
  check(frows.length === 2 && frows[0]!.counters!.dispositions.executed === 1 && frows[0]!.counters!.busySeconds.execution === 60, 'four concurrent flushes with a slow DB write each bucket once: no double count, no lost bucket');
  check(frows.every((r) => Date.parse(r.bucketStartUtc) % 300_000 === 0 && r.windowSeconds === 300), 'rows are 5-minute epoch-aligned buckets however often flush is called');
  const thrower = new MetricsCollector(db3, { poolSize: 2, sampleGauges: () => { throw new Error('gauge sampling failed'); } });
  thrower.begin(T0 + 600_000);
  let rejected = false;
  await thrower.flush(T0 + 700_000, true).catch(() => { rejected = true; });
  check(!rejected && thrower.flushErrors >= 1, 'a failure while sampling gauges is counted and never rejects (a timer cannot raise an unhandled rejection)');
  await db3.close();

  console.log('\nthe pool persists intervals even while the trace file is truncated (cross-proof for Task #740)');
  process.env.SCOPE_LOG_DIR = join(dir, 'logs');
  process.env.SCOPE_LOG_MAX_FILE_BYTES = '1500';
  const pdb = new DbDriver(join(dir, 'p.db'));
  await setOnboardingWorkerMaxima(pdb, { execution: 2, discovery: 1, heavy: 1, retry: 1 }, new Date(T0).toISOString());
  await setOnboardingState(pdb, { provider: 'greenhouse-api' }, 'onboarded', { reason: 'test' });
  const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
  for (let i = 0; i < 3; i++) {
    const id = (await enrichPosting(pdb, { origin: 'ats', url: `https://boards.greenhouse.io/acme/jobs/${i}`, provider: 'x', company: 'Acme', title: `R${i}`, snapshot: snap })).postingId!;
    await pdb.query('UPDATE retrieval_retries SET next_retry_at = ?, first_attempt_at = ?, provider = ?, attempt_count = 0 WHERE posting_id = ?', [new Date(T0 - 100_000).toISOString(), new Date(T0 - 100_000).toISOString(), 'boards.greenhouse.io', id]);
  }
  const traceLogger = createLogger({ component: 'onboarding-trace', mirror: false });
  await runPoolPass({
    db: pdb, now: () => new Date(T0),
    log: (event: string, meta?: Record<string, unknown>) => { traceLogger.write({ runId: 'r', level: 'INFO', event, status: 'info', metadata: meta ?? {} }); },
    execute: async (r: { postingIds: number[] }) => {
      await new Promise((ok) => setTimeout(ok, 600));
      await pdb.query(`DELETE FROM retrieval_retries WHERE posting_id IN (${r.postingIds.map(() => '?').join(',')})`, r.postingIds);
    },
  } as never, { workerPrefix: 'mc' });
  const traceFile = join(process.env.SCOPE_LOG_DIR!, readdirSync(process.env.SCOPE_LOG_DIR!).find((n) => n.startsWith('onboarding-trace-'))!);
  check(readFileSync(traceFile, 'utf8').includes('"log.truncated"'), 'the trace file really hit its (reduced) cap');
  const prows = await load(pdb);
  const executed = prows.reduce((n, r) => n + (r.counters!.dispositions.executed ?? 0), 0);
  check(prows.length >= 1 && executed === 3 && prows.every((r) => r.gauges!.capacity?.execution === 2 && r.coveredSeconds > 0), 'every served item is in canonical intervals with specialized capacity although trace events were dropped');
  check(slotUtilization(prows).value !== null && prows.reduce((n, r) => n + r.counters!.busySeconds.execution, 0) > 1, 'busy seconds were recorded for the executed work');
  await pdb.close();

  console.log('\nretrieval attempts come from the retrieval cycle report, not from pool dispositions');
  const adb = new DbDriver(join(dir, 'att.db'));
  await setOnboardingWorkerMaxima(adb, { execution: 2, discovery: 1, heavy: 1, retry: 1 }, new Date(T0).toISOString());
  await setOnboardingState(adb, { provider: 'greenhouse-api' }, 'onboarded', { reason: 'test' });
  const aids: number[] = [];
  for (let i = 0; i < 3; i++) {
    const id = (await enrichPosting(adb, { origin: 'ats', url: `https://boards.greenhouse.io/acme/jobs/a${i}`, provider: 'x', company: 'Acme', title: `A${i}`, snapshot: { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const } })).postingId!;
    await adb.query('UPDATE retrieval_retries SET next_retry_at = ?, first_attempt_at = ?, provider = ?, attempt_count = 0 WHERE posting_id = ?', [new Date(T0 - 100_000 - i).toISOString(), new Date(T0 - 100_000 - i).toISOString(), 'boards.greenhouse.io', id]);
    aids.push(id);
  }
  await runPoolPass({
    db: adb, now: () => new Date(T0), log: () => {},
    execute: async (r: { postingIds: number[]; onAttempt?: (e: { provider: string; outcome: 'verified' | 'retried'; atMs: number }) => void }) => {
      const n = aids.indexOf(r.postingIds[0]!);
      if (n !== 2) await adb.query('DELETE FROM retrieval_retries WHERE posting_id = ?', [r.postingIds[0]]);
      if (n === 0) r.onAttempt?.({ provider: 'boards.greenhouse.io', outcome: 'verified', atMs: Date.now() });
      if (n === 1) r.onAttempt?.({ provider: 'boards.greenhouse.io', outcome: 'retried', atMs: Date.now() });
      return n === 0 ? { attempted: 1, verified: 1 } : n === 1 ? { attempted: 1, verified: 0 } : { attempted: 0, verified: 0 }; // verified / failed attempt / paced: nothing attempted
    },
  } as never, { workerPrefix: 'att' });
  const arows = await load(adb);
  const aer = errorRate(arows);
  const aAtt = arows.reduce((n, r) => n + (r.counters!.retrievalAttempts ?? 0), 0), aVer = arows.reduce((n, r) => n + (r.counters!.retrievalVerified ?? 0), 0);
  check(aAtt === 2 && aVer === 1 && aer.numerator === 1 && aer.denominator === 2 && aer.value === 0.5, 'two real attempts, one verified: Error Rate 1/2; the posting whose claim was refused as paced (attempted 0) is in neither part');
  check(arows.reduce((n, r) => n + Object.values(r.counters!.dispositions).reduce((m, v) => m + (v ?? 0), 0), 0) >= 3, 'the pool dispositions still record all three items; they are just not the denominator');
  await adb.close();

  console.log('\ncollector health is CURRENT state: a recovered transient error is history, a persistent one stays failed');
  const dbH = new DbDriver(join(dir, 'health.db'));
  let lostAck = true;
  const flakyDb = { query: (...a: never[]) => (dbH.query as never as (...x: never[]) => unknown)(...a), transaction: async (fn: never) => { const r = await dbH.transaction(fn); if (lostAck) { lostAck = false; throw new Error('ack lost'); } return r; } } as unknown as DbDriver;
  const hc = new MetricsCollector(flakyDb, { poolSize: 2, sampleGauges: gaugeStub });
  hc.begin(T0);
  hc.result('executed', T0 + 5_000);
  await hc.flush(T0 + 301_000);
  const d1 = hc.diagnostics();
  check(d1.lifetimeErrors === 1 && d1.unresolvedError === 'ack lost' && d1.pendingBuckets.length === 1, 'one lost acknowledgement: the lifetime count rises, the error is unresolved and the generation is pending');
  await hc.flush(T0 + 302_000, true);
  const d2 = hc.diagnostics();
  check(d2.lifetimeErrors === 1 && d2.unresolvedError === null && d2.pendingBuckets.length === 0, 'the retry succeeds: history keeps the count but current error is null and nothing is pending');
  check((await load(dbH))[0]!.counters!.dispositions.executed === 1, 'and the bucket was counted once');
  let deadDb = true;
  const brokenDb = { query: (...a: never[]) => (dbH.query as never as (...x: never[]) => unknown)(...a), transaction: async (fn: never) => { if (deadDb) throw new Error('db down'); return dbH.transaction(fn); } } as unknown as DbDriver;
  const hc2 = new MetricsCollector(brokenDb, { poolSize: 2, sampleGauges: gaugeStub });
  hc2.begin(T0 + 3_600_000);
  hc2.result('executed', T0 + 3_600_000 + 5_000);
  await hc2.flush(T0 + 3_600_000 + 301_000);
  await hc2.flush(T0 + 3_600_000 + 400_000, true);
  const d3 = hc2.diagnostics();
  check(d3.unresolvedError === 'db down' && d3.pendingBuckets.length >= 1, 'a persistent failure stays failed with pending-bucket evidence');
  deadDb = false;
  await hc2.flush(T0 + 3_600_000 + 500_000, true);
  check(hc2.diagnostics().unresolvedError === null && hc2.diagnostics().pendingBuckets.length === 0 && (await load(dbH)).some((r) => r.bucketStartUtc === iso0(T0 + 3_600_000)), 'once the database is back the pending generation lands and the current error clears');
  await dbH.close();

  console.log('\nthe pool pass completes when interval persistence fails at the final flush');
  const fdb = new DbDriver(join(dir, 'q.db'));
  await setOnboardingWorkerMaxima(fdb, { execution: 2, discovery: 1, heavy: 1, retry: 1 }, new Date(T0).toISOString());
  await setOnboardingState(fdb, { provider: 'greenhouse-api' }, 'onboarded', { reason: 'test' });
  const fid = (await enrichPosting(fdb, { origin: 'ats', url: 'https://boards.greenhouse.io/acme/jobs/99', provider: 'x', company: 'Acme', title: 'R', snapshot: snap })).postingId!;
  await fdb.query('UPDATE retrieval_retries SET next_retry_at = ?, first_attempt_at = ?, provider = ?, attempt_count = 0 WHERE posting_id = ?', [new Date(T0 - 100_000).toISOString(), new Date(T0 - 100_000).toISOString(), 'boards.greenhouse.io', fid]);
  await fdb.query('DROP TABLE onboarding_metric_intervals'); // every interval write now fails
  const events: string[] = [];
  let passError: unknown = null;
  let res: { lanes: unknown[] } | undefined;
  try {
    res = await runPoolPass({
      db: fdb, now: () => new Date(T0), log: (event: string, meta?: Record<string, unknown>) => { events.push(`${event}:${String(meta?.kind ?? '')}`); },
      execute: async (r: { postingIds: number[] }) => { await fdb.query('DELETE FROM retrieval_retries WHERE posting_id = ?', [r.postingIds[0]]); },
    } as never, { workerPrefix: 'mf' }) as never;
  } catch (e) { passError = e; }
  check(passError === null && (res?.lanes.length ?? 0) >= 1, 'a failing interval write does not fail a completed operational pass');
  check(events.includes('trace.interval.summary:pass_end') && events.some((e) => e.startsWith('trace.pass.end')), 'the pass-end summary and pass.end are still emitted');
  const ftick = (await fdb.query<{ last_error: string | null; last_result: string | null }>("SELECT last_error, last_result FROM onboarding_maintenance_ticks WHERE lane = 'metrics-collector'"))[0];
  check(events.some((e) => e.startsWith('metrics.flush_failed')) && !!ftick?.last_error, 'a persistent failed history write is not silent: a metrics.flush_failed event (ERROR in the orchestrator log) and a maintenance-evidence row with last_error, while the pass itself is untouched');
  await fdb.close();
} finally {
  if (savedDir === undefined) delete process.env.SCOPE_LOG_DIR; else process.env.SCOPE_LOG_DIR = savedDir;
  if (savedCap === undefined) delete process.env.SCOPE_LOG_MAX_FILE_BYTES; else process.env.SCOPE_LOG_MAX_FILE_BYTES = savedCap;
  rmSync(dir, { recursive: true, force: true });
}
