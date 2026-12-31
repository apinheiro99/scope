// tests/onboarding-observability-wiring.test.ts — Taiga SCOPE Task #738 (Story #731): the persisted settings (Task #732) drive the
// collector's aggregation interval and the retention maintenance prospectively, without rewriting history. Throw-away DB only.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { runPoolPass } from '../src/onboarding-pool.ts';
import { mergeInterval } from '../src/onboarding-metrics-collector.ts';
import { emptyCounters, METRICS_SCHEMA_VERSION, type MetricInterval } from '../src/onboarding-metrics-contract.ts';
import { DEFAULT_RETENTION, maintainMetricsIfDue, readRetentionPolicy } from '../src/onboarding-metrics-retention.ts';
import { ONBOARDING_OBSERVABILITY_KEYS as K } from '../lib/onboarding-observability-settings.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-obs-wiring-'));
const maintenance = { 'maintenance:expired-recheck': async () => ({ ok: true }), 'maintenance:revalidation': async () => ({ ok: true }) };
try {
  const db = new DbDriver(join(dir, 'w.db'));
  const set = (key: string, value: string | number) => db.query('INSERT INTO runtime_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, String(value), '2026-10-14T00:00:00.000Z']);
  const grans = async () => (await db.query<{ g: number; n: number }>('SELECT effective_granularity AS g, COUNT(*) AS n FROM onboarding_metric_intervals GROUP BY effective_granularity ORDER BY g')).map((r) => `${r.g}x${r.n}`).join(',');
  const pass1 = (nowMs: number) => runPoolPass({ db, now: () => new Date(nowMs) } as never, { workerPrefix: 't', maintenance });

  console.log('\ncollector interval: sampled once per pass, prospective only');
  check(await grans() === '', 'no metric rows before any pass');
  await set(K.aggregationIntervalMinutes, 7);
  await pass1(Date.now());
  check(await grans() === '420x1', 'a pass with the interval set to 7 minutes writes a 420 s bucket');
  const before = JSON.stringify(await db.query('SELECT * FROM onboarding_metric_intervals'));
  await set(K.aggregationIntervalMinutes, 3);
  check(JSON.stringify(await db.query('SELECT * FROM onboarding_metric_intervals')) === before, 'editing the setting changes no stored metric row');
  await pass1(Date.now() + 3 * 86_400_000); // lanes are due again: this pass collects with the new interval
  const after = await grans();
  check(after.includes('180x') && after.includes('420x1'), `the next pass uses 3 minutes and the old 420 s row is untouched (old and new granularity coexist: ${after})`);
  await set(K.aggregationIntervalMinutes, 99); // invalid stored value: the contract reads defaults, never a bad interval
  await pass1(Date.now() + 6 * 86_400_000);
  check((await grans()).includes('300x'), 'an invalid stored interval falls back to the 5-minute default');

  await set(K.aggregationIntervalMinutes, 5); // the invalid 99 above would make the whole stored block read as defaults (Task #732 contract)
  console.log('\nretention policy: sampled per maintenance evaluation, laneProviderDays -> laneDays');
  check(JSON.stringify(await readRetentionPolicy(db)) === JSON.stringify(DEFAULT_RETENTION), 'no stored retention rows read as the 30/60/90 defaults');
  await set(K.detailedDays, 10); await set(K.hourlyDays, 20); await set(K.laneProviderDays, 40);
  const pol = await readRetentionPolicy(db);
  check(pol.detailedDays === 10 && pol.hourlyDays === 20 && pol.laneDays === 40, `the stored block maps to the RetentionPolicy (laneProviderDays -> laneDays): ${JSON.stringify(pol)}`);
  await set(K.detailedDays, 25); // 25 > hourly 20: inconsistent block
  check(JSON.stringify(await readRetentionPolicy(db)) === JSON.stringify(DEFAULT_RETENTION), 'an inconsistent stored block reads as the defaults');
  await set(K.detailedDays, 10);

  console.log('\nretention maintenance: an edit performs no GC; the next due run uses the new policy');
  const NOW = '2026-10-16T12:30:00.000Z';
  const NOWMS = Date.parse(NOW);
  const old = Math.floor((NOWMS - 15 * 86_400_000) / 3_600_000) * 3_600_000; // 15 days old: kept by the 30-day default, outside a 10-day policy
  const counters = { ...emptyCounters(), dispositions: { executed: 1 }, byLane: { 'greenhouse-api': { results: 1, errors: 0, busySeconds: 60 } }, busySeconds: { execution: 60, discovery: 0, maintenance: 0 } };
  const row: MetricInterval = { schemaVersion: METRICS_SCHEMA_VERSION, bucketStartUtc: new Date(old).toISOString(), bucketEndUtc: new Date(old + 300_000).toISOString(), windowSeconds: 300, effectiveGranularity: 300, source: 'pool_collector', coverage: 'observed', coveredSeconds: 300, gapReason: null, counters,
    gauges: { poolSize: 4, activeExecution: 0, activeDiscovery: 0, eligibleExecutionDemand: 0, queueExecution: 0, queueDiscovery: 0, pacedHeldPostings: 0, pacedHeldLanes: 0, oldestClaimAgeSeconds: null } };
  await db.query('DELETE FROM onboarding_metric_intervals'); await db.query("DELETE FROM onboarding_maintenance_ticks WHERE lane = 'metrics-retention'");
  await mergeInterval(db, row, NOW);
  const n = async (t: string) => (await db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`))[0]!.n;
  check(await n('onboarding_metric_intervals') === 1, 'one 15-day-old interval row exists; editing detailedDays to 10 (done above) deleted nothing');
  const run1 = await maintainMetricsIfDue(db, NOW, await readRetentionPolicy(db));
  check(run1.ran === true && await n('onboarding_metric_intervals') === 0, 'the next due maintenance run applies the new 10-day policy to the old detailed row');
  check(await n('onboarding_metric_hourly') >= 1, 'its history was rolled up into hourly rows first, not erased');
  await set(K.detailedDays, 1);
  const run2 = await maintainMetricsIfDue(db, NOW, await readRetentionPolicy(db));
  check(run2.ran === false, 'a not-due evaluation does not run: a policy edit alone triggers no GC');
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
