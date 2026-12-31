import type { DbDriver } from './db/driver.ts';
import type { EvidenceRecord } from './retrieval-evidence.ts';
import type { RecipeSpec } from './provider-recipe.ts';
import { validateLaneStrategy } from './provider-recipe.ts';
import { strategyAttemptSucceeded } from './recipe-engine.ts';
import { specFingerprint } from './strategy-fingerprint.ts';
import { submitLaneStrategy } from './lane-strategy-submission.ts';

export type HeavyStrategyHandoffResult =
  | { ok: true; fingerprint: string }
  | { ok: false; error: string };

/**
 * A Heavy read may discover that an explicit deterministic Strategy works only after rendering.
 * Heavy never activates it directly: it can only hand the already-executed, fully-read Strategy back to the normal
 * Strategy Catalog submission path. The next governed Discovery run remains the sole proof/activation authority.
 */
export async function handoffHeavyStrategy(
  db: DbDriver,
  lane: string,
  spec: RecipeSpec,
  evidence: EvidenceRecord,
  now: string = new Date().toISOString(),
): Promise<HeavyStrategyHandoffResult> {
  const v = validateLaneStrategy(spec);
  if (!v.ok) return { ok: false, error: `invalid_recipe: ${v.errors.join('; ')}` };
  if (spec.provider !== lane) return { ok: false, error: 'spec_provider_must_equal_lane' };
  if (evidence.rung !== 'rendered_dom' || evidence.outcome !== 'verified') return { ok: false, error: 'heavy_strategy_not_verified' };
  const fingerprint = specFingerprint(JSON.stringify(spec));
  if (!strategyAttemptSucceeded(evidence, fingerprint)) return { ok: false, error: 'heavy_strategy_reading_not_proven' };
  const submitted = await submitLaneStrategy(db, lane, spec, 'heavy-retrieval', now);
  return submitted.ok ? { ok: true, fingerprint: submitted.fingerprint } : submitted;
}
