// tests/lane-strategy-submission.test.ts — Taiga SCOPE Task #893 (ADR-0079): the simplified Strategy model. A failed Strategy attempt is ONE history row and is never
// selected again; a valid declarative Strategy becomes the next one Discovery attempts with no case/promotion step; an invalid or already-failed payload mutates nothing.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { RECIPE_SCHEMA_VERSION } from '../src/provider-recipe.ts';
import { laneSpec } from './support/lane-recipe-fixture.ts';
import { baseLaneStrategy, ensureLane, listStrategyAttempts, nextLaneStrategy, recordStrategyAttemptFailed } from '../src/lane-strategy-catalog.ts';
import { revalidateLane } from '../src/lane-lifecycle.ts';
import { readUnresolvedLanes, submitLaneStrategy } from '../src/lane-strategy-submission.ts';
import { readLaneCatalog } from '../src/lane-catalog-read.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-lane-strategy-submission-'));
const LANE = 'gen.example.org';
const NOW = '2026-10-26T00:00:00.000Z';
const spec = (variant = 'a') => laneSpec(LANE, variant);
const countRows = async (db: DbDriver, table: string) => Number((await db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))[0].n);

try {
  const db = new DbDriver(join(dir, 's.db'));
  await ensureLane(db, LANE, NOW);

  console.log('\nno strategy yet: the "no strategy" attempt is the first option, then the lane is Unresolved');
  const first = await nextLaneStrategy(db, LANE);
  check(first !== null && first.recipeId === null, 'a fresh lane has one thing to try: its base (here: nothing)');
  const base = await baseLaneStrategy(db, LANE);
  check(await recordStrategyAttemptFailed(db, LANE, { ...base, reason: 'no_reusable_strategy', runId: 1 }, NOW), 'the failed attempt is recorded');
  check(!(await recordStrategyAttemptFailed(db, LANE, { ...base, reason: 'no_reusable_strategy', runId: 2 }, NOW)), 'the same Strategy is recorded ONCE (second write is a no-op)');
  check((await listStrategyAttempts(db, LANE)).length === 1 && (await nextLaneStrategy(db, LANE)) === null, 'counts come from history; nothing is left to try, so the failed Strategy is never auto-selected again');
  const ctx = await readUnresolvedLanes(db);
  check(ctx.length === 1 && ctx[0].lane === LANE && ctx[0].attempts.length === 1, 'the Unresolved context read returns the lane with its prior attempt');
  const cat = (await readLaneCatalog(db, NOW)).rows.find((r) => r.lane === LANE)!;
  check(cat.unresolved?.attempts === 1 && cat.lifecycle === 'discovery', 'the Catalog shows Unresolved (attempts derived from history) on a Discovery lane');

  console.log('\nsubmission: invalid mutates nothing, valid becomes the next Strategy');
  const recipesBefore = await countRows(db, 'provider_recipes');
  const historyBefore = await countRows(db, 'lane_strategy_history');
  const bad = await submitLaneStrategy(db, LANE, { schemaVersion: RECIPE_SCHEMA_VERSION, provider: LANE, steps: [{ op: 'eval', code: 'x' }] }, 'test', NOW);
  check(!bad.ok && (await countRows(db, 'provider_recipes')) === recipesBefore && (await countRows(db, 'lane_strategy_history')) === historyBefore, 'an invalid payload is rejected with zero mutation');
  const other = await submitLaneStrategy(db, LANE, { ...spec(), provider: 'other.example.org' }, 'test', NOW);
  check(!other.ok && other.error === 'spec_provider_must_equal_lane' && (await countRows(db, 'provider_recipes')) === recipesBefore, 'a spec for another lane is rejected with zero mutation');
  const unknown = await submitLaneStrategy(db, 'nolane.example.org', { ...spec(), provider: 'nolane.example.org' }, 'test', NOW);
  check(!unknown.ok && unknown.error === 'lane_not_found', 'an unknown lane is rejected');
  const ok = await submitLaneStrategy(db, LANE, spec(), 'test', NOW);
  const next = await nextLaneStrategy(db, LANE);
  check(ok.ok && ok.ok && next?.recipeId === null && next.fingerprint === ok.fingerprint && next.specJson !== undefined && !('version' in ok), 'a valid Strategy is immediately the next one Discovery attempts (no case, receipt or promotion step)');
  check((await readUnresolvedLanes(db)).length === 0 && (await readLaneCatalog(db, NOW)).rows.find((r) => r.lane === LANE)!.unresolved === null, 'and the lane is no longer Unresolved');

  console.log('\nthe submitted Strategy fails once and is not retried; resubmitting it is refused');
  check(ok.ok && await recordStrategyAttemptFailed(db, LANE, { fingerprint: ok.fingerprint, kind: 'recipe', recipeId: null, reason: 'strategy_mismatch', runId: 3 }, NOW), 'the attempt of the submitted Strategy is recorded');
  check((await nextLaneStrategy(db, LANE)) === null && (await listStrategyAttempts(db, LANE)).length === 2, 'it is not selected again; two attempts in history');
  const recipes2 = await countRows(db, 'provider_recipes');
  const again = await submitLaneStrategy(db, LANE, spec(), 'test', NOW);
  check(!again.ok && again.error === 'strategy_already_failed' && (await countRows(db, 'provider_recipes')) === recipes2, 'resubmitting a failed Strategy is refused with zero mutation');
  const different = await submitLaneStrategy(db, LANE, spec('b'), 'test', NOW);
  check(different.ok && (await nextLaneStrategy(db, LANE))?.fingerprint === (different.ok ? different.fingerprint : ''), 'a different Strategy is attempted normally');

  console.log('\na governed Revalidate starts a new cycle');
  check(await recordStrategyAttemptFailed(db, LANE, { ...(await nextLaneStrategy(db, LANE))!, reason: 'strategy_mismatch', runId: 4 }, NOW) && (await nextLaneStrategy(db, LANE)) === null, 'everything failed again: Unresolved');
  await revalidateLane(db, LANE, { reason: 'operator', now: NOW });
  check((await nextLaneStrategy(db, LANE)) !== null, 'after Revalidate the attempts of the previous cycle no longer count');
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
