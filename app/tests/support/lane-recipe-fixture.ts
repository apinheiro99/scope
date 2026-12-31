// tests/support/lane-recipe-fixture.ts — Taiga SCOPE Task #893: makes a lane-level recipe ACTIVE the only real way (submitted Strategy -> run-bound proof -> activateLaneStrategy).
import type { DbDriver } from '../../src/db/driver.ts';
import { beginDiscoveryRun, ensureLane, finishDiscoveryRun, strategyFingerprint } from '../../src/lane-strategy-catalog.ts';
import { submitLaneStrategy } from '../../src/lane-strategy-submission.ts';
import { activateLaneStrategy, type RecipeRecord } from '../../src/provider-recipe-store.ts';
import { buildEvidence } from '../../src/retrieval-evidence.ts';
import { runRecipe } from '../../src/recipe-engine.ts';
import { RECIPE_SCHEMA_VERSION, type RecipeSpec } from '../../src/provider-recipe.ts';

/** A valid lane Strategy (the executable subset): extracts `title` from the page text. `variant` makes a different canonical spec. */
export const laneSpec = (lane: string, variant = 'a'): RecipeSpec => ({ schemaVersion: RECIPE_SCHEMA_VERSION, provider: lane, steps: [{ op: 'extract', field: 'title', pattern: `(${variant === 'a' ? 'description' : variant})` }] });

/** A live Discovery run identity bound to a spec fingerprint (not finalized): the proof promoteWithStrategy accepts for a recipe fingerprint. */
export async function proofOfSpec(db: DbDriver, lane: string, specJson: string, now: string): Promise<{ runId: number; epoch: number }> {
  await ensureLane(db, lane, now);
  await db.query("UPDATE lane_discovery_runs SET status = 'completed', finished_at = ? WHERE provider = ? AND status = 'running'", [now, lane]);
  const id = Number((await db.query<{ id: number }>("INSERT INTO lane_discovery_runs (provider, status, phase, rung_index, ladder, created_at, updated_at, strategy_fingerprint) VALUES (?, 'running', 'ladder', 0, '[]', ?, ?, ?) RETURNING id", [lane, now, now, strategyFingerprint({ kind: 'recipe', lane, specJson })]))[0].id);
  return beginDiscoveryRun(db, lane, id, now);
}

export async function activateLaneRecipe(db: DbDriver, spec: RecipeSpec, now: string): Promise<RecipeRecord> {
  await ensureLane(db, spec.provider, now);
  const sub = await submitLaneStrategy(db, spec.provider, spec, 'fixture', now);
  if (!sub.ok) throw new Error(sub.error);
  await db.query("UPDATE lane_discovery_runs SET status = 'completed', finished_at = ? WHERE provider = ? AND status = 'running'", [now, spec.provider]);
  const id = Number((await db.query<{ id: number }>("INSERT INTO lane_discovery_runs (provider, status, phase, rung_index, ladder, created_at, updated_at, strategy_fingerprint) VALUES (?, 'running', 'ladder', 0, '[]', ?, ?, ?) RETURNING id", [spec.provider, now, now, sub.fingerprint]))[0].id);
  const proof = await beginDiscoveryRun(db, spec.provider, id, now);
  const fin = await finishDiscoveryRun(db, spec.provider, proof, now, 'proved');
  if (!fin.applied || !fin.proved) throw new Error('fixture proof was not accepted');
  const act = await activateLaneStrategy(db, spec, now, proof);
  if (!act.ok) throw new Error(act.error);
  await db.query("UPDATE lane_discovery_runs SET status = 'completed', stop_reason = 'ladder_clean', finished_at = ? WHERE id = ?", [now, id]); // as the orchestrator settles a proved run
  return act.value;
}

/** What the canonical ladder attaches to a verified outcome when a submitted Strategy was injected: evidence attributed by fingerprint plus the Strategy's own reading of the page. */
export function strategyEvidence(strategy: { fingerprint: string; spec: RecipeSpec } | undefined, text = 'A real description of the job.') {
  if (!strategy) return undefined;
  const ref = { fingerprint: strategy.fingerprint };
  const evidence = buildEvidence({ stage: 'http', outcome: 'verified', reason: 'title_match', recipe: ref });
  const run = runRecipe(strategy.spec, ref, { text });
  evidence.recipeReading = { signals: run.signals, missing: run.missing };
  return evidence;
}
