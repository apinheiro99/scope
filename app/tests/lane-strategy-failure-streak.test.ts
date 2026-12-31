// tests/lane-strategy-failure-streak.test.ts — Taiga SCOPE Task #892 (ADR-0080): ten consecutive non-conclusive failures under the same effective
// Strategy invalidate it through the Catalog owner (the lane returns to Revalidating, i.e. Discovery); a success resets the streak; the streak is a durable
// column of the runtime row, so it survives a new connection; a new Strategy never inherits it. Real migrations, throw-away DB.
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { ensureLane, getLane, listVersions, recordLaneAttempt, revalidateCatalogLane, routeOf, STRATEGY_FAILURE_LIMIT } from '../src/lane-strategy-catalog.ts';
import { activateLaneRecipe, laneSpec } from './support/lane-recipe-fixture.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-streak-'));
const path = join(dir, 's.db');
const NOW = '2026-10-26T12:00:00.000Z';
const LANE = 'jobs.learned.example.org';
try {
  let db = new DbDriver(path);
  const streak = async (d: DbDriver) => Number((await d.query<{ n: number }>('SELECT failure_streak AS n FROM lane_strategy_runtime WHERE lane = ?', [LANE]))[0].n);
  await activateLaneRecipe(db, laneSpec(LANE), NOW);
  check(STRATEGY_FAILURE_LIMIT === 10, 'the threshold is the PO-fixed 10');

  console.log('\nfailures 1..9 keep the Strategy; a success resets');
  for (let i = 0; i < 9; i++) await recordLaneAttempt(db, LANE, 'failure', NOW);
  check((await streak(db)) === 9 && (await getLane(db, LANE))!.lifecycle === 'active', 'nine consecutive failures: still Active, streak 9');
  await recordLaneAttempt(db, LANE, 'success', NOW);
  check((await streak(db)) === 0, 'a success resets the streak');
  for (let i = 0; i < 9; i++) await recordLaneAttempt(db, LANE, 'failure', NOW);
  check((await getLane(db, LANE))!.lifecycle === 'active', 'nine more after the reset: the earlier failures were not inherited');

  console.log('\nthe streak is durable');
  await db.close();
  db = new DbDriver(path);
  check((await streak(db)) === 9, 'a new connection (restart) still sees streak 9');

  console.log('\nfailure 10 invalidates through the Catalog owner');
  const invalidated = await recordLaneAttempt(db, LANE, 'failure', NOW);
  const lane = (await getLane(db, LANE))!;
  const versions = await listVersions(db, LANE);
  check(invalidated && lane.lifecycle === 'revalidating' && lane.strategyKind === null, 'the 10th failure returns the lane to Revalidating (Discovery) with no strategy');
  check(versions.length > 0 && versions.every((v) => v.status === 'invalidated') && versions[versions.length - 1].invalidatedReason === 'strategy_failed:10_consecutive', 'the current Strategy version is invalidated with the streak as reason');
  check((await streak(db)) === 0, 'the streak is cleared with the transition');
  const more = await recordLaneAttempt(db, LANE, 'failure', NOW);
  check(!more && (await streak(db)) === 0, 'a lane that is not Active counts nothing (Discovery owns its own attempts)');

  console.log('\na new Strategy never inherits a streak');
  await db.query('UPDATE lane_strategy_runtime SET failure_streak = 4 WHERE lane = ?', [LANE]);
  await revalidateCatalogLane(db, LANE, { reason: 'test', now: NOW });
  check((await streak(db)) === 0, 'Revalidate clears the streak');

  console.log('\ncompiled Adapters are never invalidated by request failures');
  const adapter = 'linkedin.com';
  await ensureLane(db, adapter, NOW);
  for (let i = 0; i < STRATEGY_FAILURE_LIMIT + 2; i++) check(!(await recordLaneAttempt(db, adapter, 'failure', NOW)), 'Adapter failure is posting/request evidence, not Strategy invalidation');
  check((await routeOf(db, adapter)) === 'execution', 'a compiled Adapter remains Execution-routed after repeated transient failures');
  const adapterRuntime = (await db.query<{ n: number }>('SELECT failure_streak AS n FROM lane_strategy_runtime WHERE lane = ?', [adapter]))[0];
  check(Number(adapterRuntime?.n ?? 0) === 0, 'compiled Adapter does not accumulate Strategy failure streak');
  await db.close();

  console.log('\nstatic: the retired mechanisms are gone from production code');
  const src = readdirSync(join(process.cwd(), 'src')).filter((f) => f.endsWith('.ts')).map((f) => readFileSync(join(process.cwd(), 'src', f), 'utf8')).join('\n');
  check(!/runSlowCadence|laneDiscoveryBackoff|discoveryBackoffSeconds|maintenance:slow-cadence|Slow cadence|onboarding_slow_cadence_interval_hours/.test(src.replace(/Task #892[^\n]*/g, '')), 'no runSlowCadence, laneDiscoveryBackoff, discoveryBackoffSeconds, maintenance:slow-cadence or Slow cadence stage remains in src/');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
