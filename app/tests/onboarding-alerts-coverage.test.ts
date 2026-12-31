// tests/onboarding-alerts-coverage.test.ts — Taiga SCOPE Task #737, GPT Validation return: (1) a PARTIAL row never triggers an evaluation, never advances
// the cursor and never proves continuous duration; (2) coverage_gap fires LIVE while no metric row arrives and resolves when observed coverage returns,
// with deduplicated state/history and without ever treating missing data as zero or ok. Controlled intervals on a throw-away DB.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { mergeInterval } from '../src/onboarding-metrics-collector.ts';
import { emptyCounters, METRICS_SCHEMA_VERSION, type IntervalGauges, type MetricInterval } from '../src/onboarding-metrics-contract.ts';
import { evaluateAlertsIfNew, readAlertState } from '../src/onboarding-alerts.ts';
import { ONBOARDING_OBSERVABILITY_KEYS as K } from '../lib/onboarding-observability-settings.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-alerts-cov-'));
const T0 = Date.parse('2026-10-16T10:00:00.000Z');
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const gauges = (over: Partial<IntervalGauges> = {}): IntervalGauges => ({ poolSize: 4, activeExecution: 0, activeDiscovery: 0, eligibleExecutionDemand: 5, queueExecution: 40, queueDiscovery: 0, pacedHeldPostings: 0, pacedHeldLanes: 0, oldestClaimAgeSeconds: null, ...over });
/** A 5-minute interval at `slot`, observed for `covered` seconds (300 = fully observed, less = partial). */
const interval = (slot: number, covered = 300): MetricInterval => ({
  schemaVersion: METRICS_SCHEMA_VERSION, bucketStartUtc: iso(T0 + slot * 5 * MIN), bucketEndUtc: iso(T0 + (slot + 1) * 5 * MIN), windowSeconds: 300, effectiveGranularity: 300, source: 'pool_collector',
  coverage: covered >= 300 ? 'observed' : 'partial', coveredSeconds: covered, gapReason: null, counters: emptyCounters(), gauges: gauges(),
});
const nowAfter = (slot: number, extraIntervals = 0) => iso(T0 + (slot + 1 + extraIntervals) * 5 * MIN + 1000);

/** A fresh isolated DB per scenario. */
async function scenario(name: string, body: (h: { db: DbDriver; put: (r: MetricInterval) => Promise<unknown>; state: (k: string) => Promise<Awaited<ReturnType<typeof readAlertState>>[number]>; history: (k: string) => Promise<{ from_state: string | null; to_state: string; at_utc: string }[]>; cursor: () => Promise<string | null> }) => Promise<void>) {
  console.log(`\n${name}`);
  const db = new DbDriver(join(dir, `${name.replace(/\W+/g, '-')}.db`));
  const put = (r: MetricInterval) => mergeInterval(db, r, iso(T0), [[0, r.coveredSeconds]]);
  const state = async (k: string) => (await readAlertState(db)).find((s) => s.alertKey === k)!;
  const history = (k: string) => db.query<{ from_state: string | null; to_state: string; at_utc: string }>('SELECT from_state, to_state, at_utc FROM onboarding_alert_history WHERE alert_key = ? ORDER BY id', [k]);
  const cursor = async () => (await db.query<{ e: string }>('SELECT evaluated_through_utc AS e FROM onboarding_alert_evaluation'))[0]?.e ?? null;
  await body({ db, put, state, history, cursor });
  await db.close();
}
try {
  await scenario('partial rows are never an evaluation trigger', async ({ db, put, cursor }) => {
    await db.query('INSERT INTO runtime_settings (key, value, updated_at) VALUES (?, ?, ?)', [K.alertQueueDepth, '10', '2026-10-14T00:00:00.000Z']);
    await put(interval(0, 60)); // closed, gauges present, queue depth 40 >= 10, but only 60 of 300 s observed
    const r = await evaluateAlertsIfNew(db, nowAfter(0));
    check(r.evaluated === false && (await cursor()) === null && (await readAlertState(db)).length === 0, 'a newest PARTIAL closed row (e.g. the final pass flush) does not evaluate, does not advance the cursor and creates no alert state');
    await put(interval(1, 300));
    const r2 = await evaluateAlertsIfNew(db, nowAfter(1));
    check(r2.evaluated === true && (await cursor()) === iso(T0 + 2 * 5 * MIN), 'the next FULL interval evaluates and the cursor advances to it, not to the partial row');
  });

  await scenario('partial rows never prove continuous duration', async ({ db, put, state }) => {
    await put(interval(0, 300)); await put(interval(1, 120)); await put(interval(2, 300)); // full, PARTIAL, full: all starving, 10 min threshold
    await evaluateAlertsIfNew(db, nowAfter(2));
    const s = await state('execution_starvation');
    check(s.state === 'unavailable' && s.reason === 'coverage_gap', `full + partial + full is unavailable/coverage_gap, not a 15-minute starvation (${s.state}/${s.reason})`);
    await put(interval(3, 300)); // two contiguous full rows after the partial one = 600 observed seconds
    await evaluateAlertsIfNew(db, nowAfter(3));
    const s2 = await state('execution_starvation');
    check(s2.state === 'firing' && (s2.evidence as { runObservedSeconds: number }).runObservedSeconds === 600, 'two contiguous FULL rows after the partial one prove 600 s: the partial row is excluded, not counted');
  });

  await scenario('coverage_gap fires live while no row arrives and resolves when coverage returns', async ({ db, put, state, history, cursor }) => {
    await db.query('INSERT INTO runtime_settings (key, value, updated_at) VALUES (?, ?, ?)', [K.alertQueueDepth, '10', '2026-10-14T00:00:00.000Z']);
    await put(interval(0)); await put(interval(1));
    await evaluateAlertsIfNew(db, nowAfter(1));
    const cursorBefore = await cursor();
    check((await state('coverage_gap')).state === 'ok' && (await state('queue_depth')).state === 'firing', 'baseline: data is flowing, gap ok, queue depth firing from the last full row');
    check((await evaluateAlertsIfNew(db, nowAfter(1, 1))).evaluated === false, 'one missing expected interval is below the default threshold of 2: no evaluation, nothing changes');
    const live = await evaluateAlertsIfNew(db, nowAfter(1, 2));
    const gap = await state('coverage_gap');
    check(live.evaluated === true && live.silent === true && gap.state === 'firing' && gap.sinceUtc === iso(T0 + 2 * 5 * MIN), 'two expected intervals with NO new row: coverage_gap is firing now, since = the end of the last observed interval');
    check((await cursor()) === cursorBefore, 'the live gap check does not move the metric cursor');
    const qd = await state('queue_depth'), st = await state('execution_starvation');
    check(qd.state === 'unavailable' && qd.reason === 'no_recent_data' && st.state === 'unavailable' && st.reason === 'no_recent_data', 'enabled evidence-based alerts become unavailable/no_recent_data (never ok, never zero) while the collector is silent');
    check((await state('low_slot_utilization')).reason === 'disabled' && (await state('success_ratio')).state === 'unavailable', 'disabled thresholds stay unavailable/disabled');
    const hCount = (await history('coverage_gap')).length;
    await evaluateAlertsIfNew(db, nowAfter(1, 4)); await evaluateAlertsIfNew(db, nowAfter(1, 6));
    const gap2 = await state('coverage_gap');
    check((await history('coverage_gap')).length === hCount && gap2.state === 'firing' && (gap2.evidence as { missingIntervals: number }).missingIntervals === 6, 'continuing silence appends no history; the current row keeps counting missing intervals (6 expected intervals missing)');
    await put(interval(9)); // data resumes after a hole of 7 intervals
    await evaluateAlertsIfNew(db, nowAfter(9));
    const back = await state('coverage_gap');
    const h = (await history('coverage_gap')).map((r) => `${r.from_state}>${r.to_state}`).join(',');
    check(back.state === 'ok' && back.resolvedAt === iso(T0 + 9 * 5 * MIN) && h === 'null>ok,ok>firing,firing>ok', `observed coverage returning resolves it at the start of the first row back, with exactly one firing and one resolution (${h})`);
    check((await state('queue_depth')).state === 'firing' && (await state('execution_starvation')).reason !== 'no_recent_data', 'the evidence-based alerts are evaluated normally again from the new full interval');
  });

  await scenario('a partial row after silence resolves the gap; evidence alerts wait for a full interval', async ({ db, put, state }) => {
    await put(interval(0)); await put(interval(1));
    await evaluateAlertsIfNew(db, nowAfter(1));
    await evaluateAlertsIfNew(db, nowAfter(1, 3));
    check((await state('coverage_gap')).state === 'firing', 'silent: firing');
    await put(interval(6, 90));
    await evaluateAlertsIfNew(db, nowAfter(6));
    check((await state('coverage_gap')).state === 'ok' && (await state('execution_starvation')).reason === 'no_recent_data', 'a partial row proves the collector is back (gap resolves) but is not evidence: starvation stays unavailable/no_recent_data');
    await put(interval(7));
    await evaluateAlertsIfNew(db, nowAfter(7));
    check((await state('execution_starvation')).reason !== 'no_recent_data', 'the next full interval evaluates it again');
  });

  await scenario('no data at all is not a gap (nothing is expected yet)', async ({ db }) => {
    const r = await evaluateAlertsIfNew(db, nowAfter(0, 50));
    check(r.evaluated === false && (await readAlertState(db)).length === 0, 'an empty metric table does not fire coverage_gap');
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
