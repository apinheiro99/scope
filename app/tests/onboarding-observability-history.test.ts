// tests/onboarding-observability-history.test.ts — Task #726 (Story #717, Epic #715): the bounded historical onboarding HTTP read models
// (GET /onboarding/observability/summary|series|lanes|alerts) over the persisted metric/alert history, on an isolated temp PostgreSQL.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail } from './helpers.mjs';

const dir = mkdtempSync(join(tmpdir(), 'scope-obs-history-'));
const dbPath = join(dir, 'scope-test.db');
const prevTz = process.env.TZ;
const prevDb = process.env.SCOPE_DB;
const prevTracker = { t: process.env.SCOPE_TRACKER, d: process.env.SCOPE_TRACKER_DB, b: process.env.SCOPE_BACKUP_DIR, l: process.env.SCOPE_LOG_DIR };
process.env.SCOPE_DB = dbPath;
process.env.SCOPE_TRACKER = join(dir, 'applications.md');
process.env.SCOPE_TRACKER_DB = dbPath;
process.env.SCOPE_BACKUP_DIR = join(dir, 'backups');
process.env.SCOPE_LOG_DIR = join(dir, 'logs');

const { DbDriver } = await import('../src/db/driver.ts');
const { mergeInterval } = await import('../src/onboarding-metrics-collector.ts');
const { emptyCounters, METRICS_SCHEMA_VERSION } = await import('../src/onboarding-metrics-contract.ts');
const { rollupHours } = await import('../src/onboarding-metrics-rollup.ts');
const { readSummary, readSeries, parseRange, parseMetric } = await import('../src/onboarding-observability-read.ts');
type MetricInterval = import('../src/onboarding-metrics-contract.ts').MetricInterval;

const check = (ok: boolean, what: string, extra?: unknown) => (ok ? pass(what) : fail(`${what}${extra === undefined ? '' : ' :: ' + JSON.stringify(extra)}`));
const iso = (ms: number) => new Date(ms).toISOString();
const H1 = Date.now() - 24 * 60 * 60 * 1000;
const HOUR = new Date(H1); HOUR.setUTCMinutes(0, 0, 0);
const H1_MS = HOUR.getTime();
const NOW = iso(H1_MS + 26 * 60 * 60 * 1000);
const gauges = { poolSize: 4, activeExecution: 0, activeDiscovery: 0, eligibleExecutionDemand: 0, queueExecution: 0, queueDiscovery: 0, pacedHeldPostings: 0, pacedHeldLanes: 0, oldestClaimAgeSeconds: null };
const row = (startMs: number, dequeued: number, lanes: Record<string, number>, over: Partial<MetricInterval> = {}, overflow = false): MetricInterval => {
  const counters = { ...emptyCounters(), dequeued: { execution: dequeued, discovery: 0, maintenance: 0 }, busySeconds: { execution: 60, discovery: 0, maintenance: 0 },
    byLane: Object.fromEntries(Object.entries(lanes).map(([l, n]) => [l, { results: n, errors: 0, busySeconds: 30 }])), ...(overflow ? { laneOverflow: true } : {}) };
  return { schemaVersion: METRICS_SCHEMA_VERSION, bucketStartUtc: iso(startMs), bucketEndUtc: iso(startMs + 300_000), windowSeconds: 300, effectiveGranularity: 300, source: 'pool_collector', coverage: 'observed', coveredSeconds: 300, gapReason: null, counters, gauges, ...over };
};

let db: InstanceType<typeof DbDriver>;
try {
  db = new DbDriver(dbPath);
  // Hour 10:00: A observed (dequeued 2, two lanes), B observed ZERO, C partial 100/300 with lane overflow; the rest of the hour has no row (gap).
  await mergeInterval(db, row(H1_MS, 2, { 'greenhouse-api': 2, 'lever-api': 1 }), NOW);
  await mergeInterval(db, row(H1_MS + 300_000, 0, { 'greenhouse-api': 0 }), NOW);
  await mergeInterval(db, row(H1_MS + 600_000, 5, { 'greenhouse-api': 5 }, { coverage: 'partial', coveredSeconds: 100 }, true), NOW, [[0, 100]]);
  const fromIso = iso(H1_MS), toIso = iso(H1_MS + 3_600_000);
  const before = async () => JSON.stringify([await db.query('SELECT COUNT(*) n FROM onboarding_metric_intervals'), await db.query('SELECT COUNT(*) n FROM onboarding_metric_hourly'), await db.query('SELECT COUNT(*) n FROM onboarding_alert_history')]);

  const { buildServer } = await import('../src/observability-api/server.ts');
  const { resetDbForTests } = await import('../src/observability-api/db.ts');
  resetDbForTests();
  const app = buildServer();
  const get = async (url: string) => { const res = await app.inject({ method: 'GET', url }); return { code: res.statusCode, body: res.json() as any }; };
  const base = `from=${fromIso}&to=${toIso}`;

  console.log('\nsummary: identical totals across native / hour / day, coverage kept positional');
  const totals = [];
  for (const g of ['native', 'hour', 'day']) {
    const r = await get(`/onboarding/observability/summary?${base}&granularity=${g}`);
    totals.push(r.body.data?.totals?.dequeued?.execution?.value);
    check(r.code === 200 && r.body.status === 'ok', `summary ${g} answers 200`, r.code);
  }
  check(totals.every((t) => t === 7), 'dequeued total is 7 (2 + observed zero + 5) for native, hour and day', totals);
  const sum = (await get(`/onboarding/observability/summary?${base}&granularity=native`)).body.data;
  const states = new Set(sum.coverage.segments.map((s: any) => s.state));
  check(states.has('observed') && states.has('gap') && sum.coverage.observedSeconds === 700, 'observed 700s (300 + 300 + 100) and the rest of the hour is a gap, not full coverage', sum.coverage);

  console.log('\nseries: observed zero, partial 100/300, gap, not_retained, no_matching_rows');
  const s = (await get(`/onboarding/observability/series?metric=dequeued&${base}&granularity=native`)).body.data;
  const [a, b, c] = s.buckets;
  check(s.buckets.length === 3 && a.metric.value === 2 && b.metric.value === 0 && b.observedSeconds === 300, 'an observed zero is 0 with observedSeconds 300, not missing', b);
  check(c.windowSeconds === 300 && c.observedSeconds === 100 && c.segments.map((x: any) => x.state).join() === 'observed,gap', 'a 100/300 interval stays observed + gap', c.segments);
  const hourSeries = (await get(`/onboarding/observability/series?metric=dequeued&from=${iso(H1_MS - 3_600_000)}&to=${toIso}&granularity=hour`)).body.data;
  check(hourSeries.buckets[0].metric.value === null && hourSeries.buckets[0].metric.unavailable === 'not_observed' && hourSeries.buckets[0].segments[0].state === 'gap', 'an hour with no row is null + gap, never zero', hourSeries.buckets[0]);
  check(hourSeries.buckets[1].metric.value === 7 && hourSeries.buckets[1].windowSeconds === 3600, 'hour buckets are fixed 3600s UTC and hold the partial hour total');
  const old = (await get(`/onboarding/observability/series?metric=dequeued&from=2026-01-01T00:00:00.000Z&to=2026-01-02T00:00:00.000Z&granularity=day`)).body.data;
  check(old.coverage.segments[0].state === 'not_retained' && old.buckets[0].metric.value === null, 'a range older than retention is not_retained and null');
  const none = (await get(`/onboarding/observability/series?metric=results&lane=nonexistent-lane&from=${fromIso}&to=${iso(H1_MS + 600_000)}&granularity=native`)).body.data;
  check(none.coverage.segments.every((x: any) => x.state === 'no_matching_rows'), 'a lane with no row anywhere is no_matching_rows', none.coverage.segments);
  const lev = (await get(`/onboarding/observability/series?metric=results&lane=lever-api&${base}&granularity=native`)).body.data;
  const notItemized = lev.coverage.segments.filter((x: any) => x.state === 'gap' && x.reason === 'lane_not_itemized');
  check(notItemized.length === 1, 'where lanes were folded into other, an exact lane is a gap with reason lane_not_itemized', lev.coverage.segments);
  check(lev.buckets[0].metric.value === 1 && lev.buckets[1].metric.value === 0 && lev.buckets[1].observedSeconds === 300, 'a watched lane with no activity is observed 0 (idle), an itemized one keeps its count');

  console.log('\nlanes + alerts: bounded pagination');
  const l1 = (await get(`/onboarding/observability/lanes?${base}&limit=1`)).body.data;
  const l2 = (await get(`/onboarding/observability/lanes?${base}&limit=1&cursor=${l1.nextCursor}`)).body.data;
  check(l1.lanes.length === 1 && l1.lanes[0].lane === 'greenhouse-api' && l1.nextCursor && l2.lanes[0].lane === 'lever-api' && l2.nextCursor === null, 'lanes are keyset-paged by lane name with a final null cursor', { l1: l1.lanes[0]?.lane, l2: l2.lanes[0]?.lane });
  check(l1.lanes[0].results === 7 && l1.lanes[0].units.busySeconds === 'slot_seconds', 'lane totals keep their units');
  for (let i = 1; i <= 3; i++) await db.query("INSERT INTO onboarding_alert_history (alert_key, from_state, to_state, severity, reason, at_utc, evidence) VALUES ('coverage_gap', NULL, ?, 'warning', NULL, ?, '{}')", [i === 2 ? 'firing' : 'ok', iso(H1_MS + i * 60_000)]);
  const snapshot2 = await before();
  const al1 = (await get(`/onboarding/observability/alerts?${base}&limit=2`)).body.data;
  const al2 = (await get(`/onboarding/observability/alerts?${base}&limit=2&cursor=${al1.nextCursor}`)).body.data;
  check(al1.history.length === 2 && al1.nextCursor && al2.history.length === 1 && al2.nextCursor === null && Array.isArray(al1.current), 'alert history is paged newest-first; current state is a separate field');
  const alF = (await get(`/onboarding/observability/alerts?${base}&status=firing`)).body.data;
  check(alF.history.length === 1 && alF.history[0].toState === 'firing', 'status filter applies');

  console.log('\nbad input is a deterministic 4xx, never a 500');
  const bads = [
    `summary?to=${toIso}`, `summary?from=${fromIso}`, `summary?from=nope&to=${toIso}`, `summary?from=${toIso}&to=${fromIso}`, `summary?${base}&granularity=minute`,
    `summary?from=2024-01-01T00:00:00.000Z&to=2026-01-01T00:00:00.000Z`, `series?${base}`, `series?metric=bogus&${base}`, `series?metric=errors&group=execution&${base}`,
    `series?metric=dequeued&group=bogus&${base}`, `series?metric=dequeued&lane=x&${base}`, `lanes?${base}&limit=0`, `lanes?${base}&limit=101`, `lanes?${base}&cursor=garbage`,
    `alerts?${base}&status=bogus`, `alerts?${base}&severity=bogus`, `alerts?${base}&cursor=garbage`,
    `series?metric=dequeued&from=2026-01-01T00:00:00.000Z&to=2026-12-31T00:00:00.000Z&granularity=hour`,
  ];
  const codes = [];
  for (const u of bads) { const r = await get(`/onboarding/observability/${u}`); codes.push(r.code); if (r.code !== 400 || r.body.status !== 'error') fail(`expected 400 for ${u}, got ${r.code}`); }
  check(codes.every((x) => x === 400), `${bads.length} invalid requests all answer 400`, codes);

  console.log('\nread-only, no duplicate settings endpoint, OpenAPI');
  check((await before()) === snapshot2, 'no historical read wrote to the operational tables');
  check((await get('/onboarding/observability/settings')).code === 404 && (await get('/onboarding/observability/passes')).code === 404, 'there is no duplicate settings endpoint and no /passes (Issue #746)');
  const sets = (await get('/system/settings')).body;
  check(sets.data?.onboardingObservability?.aggregationIntervalMinutes === 5, 'effective config is read back from GET /system/settings data.onboardingObservability');
  const spec = (await get('/openapi.json')).body;
  const want = ['summary', 'series', 'lanes', 'alerts'].map((n) => `/onboarding/observability/${n}`);
  check(want.every((p) => spec.paths[p]?.get?.responses?.['200'] && spec.paths[p].get.responses['400']), 'openapi.json documents the four historical routes with 200 and 400', want.filter((p) => !spec.paths[p]));

  console.log('\nhourly rollup path gives the same totals; ratio needing per-interval pool size is explicit unavailable');
  await rollupHours(db, NOW);
  const detSummary = await readSummary(db, parseRange({ from: fromIso, to: toIso, granularity: 'hour' }, NOW)) as any;
  await db.query('DELETE FROM onboarding_metric_intervals'); // the detailed tier aged out; the hourly rollup remains
  const LATER = iso(H1_MS + 45 * 24 * 60 * 60 * 1000);
  const roll = [];
  for (const g of ['native', 'hour', 'day']) roll.push(await readSummary(db, parseRange({ from: fromIso, to: toIso, granularity: g }, LATER)) as any);
  check(detSummary.totals.dequeued.execution.value === 7 && roll.every((x) => x.totals.dequeued.execution.value === 7), 'dequeued is 7 from intervals and from the rollup, for every granularity', roll.map((x) => x.totals.dequeued.execution.value));
  check(roll[0].sources.hourlyRollupRows === 1 && roll[0].totals.slotUtilization.unavailable === 'rollup_has_no_per_interval_capacity', 'rollup totals say so and refuse a capacity ratio they cannot support');
  check(roll[0].coverage.observedSeconds === 700 && roll[0].coverage.segments.map((x: any) => x.state).join() === 'observed,gap', 'rollup coverage is still positional (700 observed, rest gap)', roll[0].coverage.segments);

  console.log('\nday buckets use the SERVER process zone (TZ) and are DST aware (23h / 24h / 25h)');
  const dayWindows = async (tz: string, from: string, to: string, now: string, at: string) => {
    process.env.TZ = tz; // the server/container clock is the only authority (Task #879)
    await mergeInterval(db, row(Date.parse(at), 4, { 'greenhouse-api': 4 }), now);
    const s = await readSeries(db, parseRange({ from, to, granularity: 'day' }, now), parseMetric('dequeued', undefined, undefined)) as any;
    return s.buckets as any[];
  };
  const ny23 = await dayWindows('America/New_York', '2026-03-08T05:00:00.000Z', '2026-03-09T04:00:00.000Z', '2026-03-20T00:00:00.000Z', '2026-03-08T12:00:00.000Z');
  check(ny23.length === 1 && ny23[0].windowSeconds === 82800 && ny23[0].bucketStartUtc === '2026-03-08T05:00:00.000Z' && ny23[0].metric.value === 4, 'New York spring-forward day is 23h (82800s) with its bucket bounds', ny23);
  const ny25 = await dayWindows('America/New_York', '2026-11-01T04:00:00.000Z', '2026-11-03T05:00:00.000Z', '2026-11-10T00:00:00.000Z', '2026-11-01T15:00:00.000Z');
  check(ny25.length === 2 && ny25[0].windowSeconds === 90000 && ny25[1].windowSeconds === 86400 && ny25[0].metric.value === 4, 'New York fall-back day is 25h (90000s), the next day 24h', ny25.map((x) => x.windowSeconds));
  const syd23 = await dayWindows('Australia/Sydney', '2026-10-03T14:00:00.000Z', '2026-10-04T13:00:00.000Z', '2026-10-10T00:00:00.000Z', '2026-10-04T00:00:00.000Z');
  check(syd23.length === 1 && syd23[0].windowSeconds === 82800 && syd23[0].bucketStartUtc === '2026-10-03T14:00:00.000Z', 'another process zone (Sydney) gets its own 23h day: nothing is hard-coded', syd23);
  process.env.TZ = 'America/New_York';

  console.log('\na database whose schema is behind answers a typed 503, not a 500');
  await db.query('ALTER TABLE onboarding_metric_intervals RENAME TO onboarding_metric_intervals_gone');
  const behind = await get(`/onboarding/observability/summary?${base}`);
  check(behind.code === 503 && /schema is behind/.test(behind.body.reason), 'missing metric tables answer 503 with the reason', behind);
} finally {
  if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz;
  for (const [k, v] of [['SCOPE_DB', prevDb], ['SCOPE_TRACKER', prevTracker.t], ['SCOPE_TRACKER_DB', prevTracker.d], ['SCOPE_BACKUP_DIR', prevTracker.b], ['SCOPE_LOG_DIR', prevTracker.l]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await db!.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}
