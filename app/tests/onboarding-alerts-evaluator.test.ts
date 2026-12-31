// tests/onboarding-alerts-evaluator.test.ts — Taiga SCOPE Task #737 (Story #731): the backend alert evaluator over closed metric intervals:
// persisted current state + transition-only history, gating on closed intervals, continuity/unavailable semantics, prospective thresholds.
// Controlled intervals on a throw-away DB; the operational DB is never opened.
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
const dir = mkdtempSync(join(tmpdir(), 'scope-alerts-'));
const T0 = Date.parse('2026-10-16T10:00:00.000Z');
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const baseGauges = (over: Partial<IntervalGauges> = {}): IntervalGauges => ({ poolSize: 4, activeExecution: 0, activeDiscovery: 0, eligibleExecutionDemand: 0, queueExecution: 0, queueDiscovery: 0, pacedHeldPostings: 0, pacedHeldLanes: 0, oldestClaimAgeSeconds: null, ...over });
/** A 5-minute observed interval starting `slot` x 5 min after T0. */
const interval = (slot: number, g: Partial<IntervalGauges> | null, busyExec = 0, busyDisc = 0): MetricInterval => ({
  schemaVersion: METRICS_SCHEMA_VERSION, bucketStartUtc: iso(T0 + slot * 5 * MIN), bucketEndUtc: iso(T0 + (slot + 1) * 5 * MIN), windowSeconds: 300, effectiveGranularity: 300, source: 'pool_collector',
  coverage: 'observed', coveredSeconds: 300, gapReason: null,
  counters: { ...emptyCounters(), busySeconds: { execution: busyExec, discovery: busyDisc, maintenance: 0 } }, gauges: g === null ? null : baseGauges(g),
});
const nowAfter = (slot: number) => iso(T0 + (slot + 1) * 5 * MIN + 1000); // just after that interval closed
try {
  const db = new DbDriver(join(dir, 'a.db'));
  const put = (r: MetricInterval) => mergeInterval(db, r, iso(T0));
  const set = (key: string, value: string | number) => db.query('INSERT INTO runtime_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, String(value), iso(T0)]);
  const del = (key: string) => db.query('DELETE FROM runtime_settings WHERE key = ?', [key]);
  const state = async (key: string) => (await readAlertState(db)).find((s) => s.alertKey === key)!;
  const history = async (key?: string) => await db.query<{ alert_key: string; from_state: string | null; to_state: string; reason: string | null; at_utc: string }>(`SELECT alert_key, from_state, to_state, reason, at_utc FROM onboarding_alert_history ${key ? 'WHERE alert_key = ?' : ''} ORDER BY id`, key ? [key] : []);
  const starving = { eligibleExecutionDemand: 5 };

  console.log('\ngating: only a new CLOSED observed interval triggers an evaluation');
  check((await evaluateAlertsIfNew(db, nowAfter(0))).evaluated === false, 'no intervals at all -> no evaluation, no rows');
  await put(interval(0, starving));
  check((await evaluateAlertsIfNew(db, iso(T0 + 2 * MIN))).evaluated === false, 'an interval that has not closed yet is not evaluated');
  const first = await evaluateAlertsIfNew(db, nowAfter(0));
  check(first.evaluated === true && (await readAlertState(db)).length === 5, 'the first closed interval creates the five alert rows');
  check((await evaluateAlertsIfNew(db, nowAfter(0))).evaluated === false, 'the same closed interval is never evaluated twice');

  console.log('\ndefaults and disabled thresholds are never reported healthy');
  const s0 = await state('execution_starvation');
  check(s0.severity === 'critical' && s0.state === 'ok', 'starvation: one interval of starvation is shorter than the default 2 x 5 = 10 minutes -> ok, critical severity');
  check((await state('coverage_gap')).state === 'ok', 'coverage gap starts ok');
  for (const k of ['queue_depth', 'low_slot_utilization', 'success_ratio']) {
    const s = await state(k);
    check(s.state === 'unavailable' && s.reason === 'disabled', `${k}: disabled threshold is unavailable/disabled, not ok`);
  }

  console.log('\nexecution starvation: fire, no duplicate transitions, resolve');
  await put(interval(1, starving));
  await evaluateAlertsIfNew(db, nowAfter(1));
  const fired = await state('execution_starvation');
  check(fired.state === 'firing' && fired.sinceUtc === iso(T0) && (fired.evidence as { runObservedSeconds: number }).runObservedSeconds === 600, 'two contiguous starving intervals (600 s >= 10 min) fire, since = start of the run, evidence carries the observed seconds');
  const hCount = (await history('execution_starvation')).length;
  await put(interval(2, starving));
  await evaluateAlertsIfNew(db, nowAfter(2));
  await put(interval(3, starving));
  await evaluateAlertsIfNew(db, nowAfter(3));
  check((await history('execution_starvation')).length === hCount && (await state('execution_starvation')).state === 'firing', 'continuing firing appends no history rows (only the current row is refreshed)');
  await put(interval(4, { eligibleExecutionDemand: 5, activeExecution: 1 }, 120));
  await evaluateAlertsIfNew(db, nowAfter(4));
  const resolved = await state('execution_starvation');
  const h = await history('execution_starvation');
  const seq = h.map((r) => `${r.from_state}>${r.to_state}`).join(',');
  check(resolved.state === 'ok' && resolved.resolvedAt !== null && seq === 'null>ok,ok>firing,firing>ok', `an active Execution worker resolves it; history is exactly the transitions (${seq})`);

  console.log('\nfree slots and demand are required (no demand / no free slot is not starvation)');
  await put(interval(5, { eligibleExecutionDemand: 0 })); await evaluateAlertsIfNew(db, nowAfter(5));
  await put(interval(6, { eligibleExecutionDemand: 5, activeDiscovery: 4 })); await evaluateAlertsIfNew(db, nowAfter(6));
  check((await state('execution_starvation')).state === 'ok', 'demand with every slot busy (activeDiscovery = poolSize) does not fire');

  console.log('\ncontinuity: a hole or a missing sample is unavailable, never zero or ok');
  await put(interval(8, starving)); // slot 7 is missing: a hole before this interval
  await evaluateAlertsIfNew(db, nowAfter(8));
  const broken = await state('execution_starvation');
  check(broken.state === 'unavailable' && broken.reason === 'coverage_gap', 'starving interval after a hole cannot prove 10 continuous minutes -> unavailable/coverage_gap');
  await put(interval(9, null)); await evaluateAlertsIfNew(db, nowAfter(9));
  const noGauges = await state('execution_starvation');
  check(noGauges.state === 'unavailable' && noGauges.reason === 'gauges_unavailable', 'an interval without gauges is unavailable, not a zero');

  console.log('\nqueue depth: threshold from settings, fire and resolve');
  await set(K.alertQueueDepth, 20);
  await put(interval(10, { queueExecution: 15, queueDiscovery: 10 })); await evaluateAlertsIfNew(db, nowAfter(10));
  const q = await state('queue_depth');
  check(q.state === 'firing' && (q.evidence as { depth: number }).depth === 25 && q.severity === 'warning', 'depth 25 >= 20 fires as a warning with the measured depth as evidence');
  await put(interval(11, { queueExecution: 3, queueDiscovery: 2 })); await evaluateAlertsIfNew(db, nowAfter(11));
  check((await state('queue_depth')).state === 'ok', 'depth 5 resolves it');

  console.log('\nlow slot utilization: only while eligible runnable demand exists');
  await set(K.alertLowSlotPercent, 50); await set(K.alertLowSlotMinutes, 10);
  await put(interval(12, { eligibleExecutionDemand: 0, queueDiscovery: 0 })); await put(interval(13, { eligibleExecutionDemand: 0, queueDiscovery: 0 }));
  await evaluateAlertsIfNew(db, nowAfter(13));
  check((await state('low_slot_utilization')).state === 'ok', 'zero utilization with NO demand is ok (not an alert)');
  await put(interval(14, { eligibleExecutionDemand: 6 }, 100, 100)); await put(interval(15, { eligibleExecutionDemand: 6 }, 100, 100));
  await evaluateAlertsIfNew(db, nowAfter(15));
  const lo = await state('low_slot_utilization');
  const util = (lo.evidence as { utilizationPercent: number }).utilizationPercent;
  check(lo.state === 'firing' && util < 50, `with demand and utilization ${util?.toFixed(1)}% < 50% for 10 minutes it fires`);

  console.log('\nsuccess ratio stays unavailable even when enabled (no canonical formula)');
  await set(K.alertSuccessRatioPercent, 90);
  await put(interval(16, {})); await evaluateAlertsIfNew(db, nowAfter(16));
  const sr = await state('success_ratio');
  check(sr.state === 'unavailable' && sr.reason === 'no_canonical_formula', 'enabled success-ratio is unavailable/no_canonical_formula, never ok');

  console.log('\nthresholds are prospective: an edit never rewrites history');
  const before = JSON.stringify(await history());
  await set(K.alertExecutionStarvationMinutes, 120); await set(K.alertQueueDepth, 1000);
  check(JSON.stringify(await history()) === before, 'editing thresholds changes no history row');
  await put(interval(17, { queueExecution: 30 })); await evaluateAlertsIfNew(db, nowAfter(17));
  check((await state('queue_depth')).state === 'ok', 'the next evaluation uses the new queue threshold (30 < 1000 -> ok)');

  console.log('\ncoverage gap: a hole of >= N expected intervals is recorded once; restart preserves state');
  await del(K.alertExecutionStarvationMinutes); await del(K.alertQueueDepth);
  await put(interval(21, {})); // slots 18-20 are missing: 3 expected intervals >= default 2
  await evaluateAlertsIfNew(db, nowAfter(21));
  const gh = await history('coverage_gap');
  const pair = gh.filter((r) => r.at_utc === iso(T0 + 18 * 5 * MIN) || r.at_utc === iso(T0 + 21 * 5 * MIN));
  check(pair.length >= 2 && pair.some((r) => r.to_state === 'firing') && pair.some((r) => r.from_state === 'firing' && r.to_state === 'ok'), 'the 3-interval hole is recorded as fired at its start and resolved when data resumed');
  const gCount = gh.length;
  await put(interval(22, {})); await evaluateAlertsIfNew(db, nowAfter(22));
  check((await history('coverage_gap')).length === gCount, 'the same hole is not recorded again by later evaluations');
  const snap = async (d: DbDriver) => JSON.stringify((await readAlertState(d)).map((s) => [s.alertKey, s.state, s.reason, s.sinceUtc]));
  const snapshot = await snap(db);
  await db.close();
  const db2 = new DbDriver(join(dir, 'a.db'));
  check((await snap(db2)) === snapshot, 'a fresh handle reads back identical current state (restart preserves it)');
  await db2.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
