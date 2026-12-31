// tests/provider-recipe.test.ts — Taiga SCOPE Task #662: recipe schema (closed primitives, no code, no guard keys),
// lifecycle transitions and the strict canary promotion decision. Pure.
import { pass, fail } from './helpers.mjs';
import { canTransition, decidePromotion, decideVisual, validateRecipe, type CanaryResult } from '../src/provider-recipe.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const good = { schemaVersion: 1, provider: 'jpmc.fa.oraclecloud.com', steps: [
  { op: 'fetch', url: '{url}' }, { op: 'extract', field: 'title', select: 'h1' }, { op: 'signal', name: 'expired_text_explicit', contains: 'no longer available' },
  { op: 'fingerprint', signature: 'a1b2c3d4', threshold: 0.9 }] };

console.log('\nschema');
check(validateRecipe(good).ok, 'a declarative recipe over the closed vocabulary validates');
check(!validateRecipe({ ...good, steps: [{ op: 'run_js', code: 'x' }] }).ok, 'an unknown primitive is rejected');
check(!validateRecipe({ ...good, steps: [{ op: 'select', eval: '1+1' }] }).ok, 'an embedded eval/script key is rejected');
check(!validateRecipe({ ...good, steps: [{ op: 'signal', nested: { guard: 'off' } }] }).ok, 'a guard/policy key is rejected at any depth');
check(!validateRecipe({ ...good, steps: [{ op: 'fingerprint', signature: 'x', threshold: 0.9, base64: 'AAAA' }] }).ok, 'a screenshot/base64 never goes into a recipe');
check(!validateRecipe({ ...good, steps: [{ op: 'fingerprint', signature: 'x', threshold: 2 }] }).ok, 'a fingerprint threshold must be in (0,1]');
check(!validateRecipe({ schemaVersion: 2, provider: 'x', steps: [] }).ok, 'wrong schema version and empty steps are rejected');

console.log('\nlifecycle');
check(canTransition('draft', 'canary') && canTransition('canary', 'active') && canTransition('active', 'retired') && canTransition('canary', 'draft'), 'draft -> canary -> active -> retired, canary may fall back to draft');
check(!canTransition('draft', 'active') && !canTransition('retired', 'active') && !canTransition('active', 'draft'), 'no skipping the canary, no resurrection of a retired recipe');

console.log('\npromotion');
const s = (postingId: number, outcome: CanaryResult['samples'][number]['outcome'] = 'verified', fp = false) => ({ postingId, board: `b${postingId}`, outcome, identityFalsePositive: fp });
check(decidePromotion({ samples: [s(1), s(2), s(3)] }, { recipeOnly: true }).promote, 'three independent clean samples promote a recipe-only change');
check(!decidePromotion({ samples: [s(1), s(2), s(3)] }, { recipeOnly: false }).promote, 'a change needing a new primitive or policy never auto-promotes');
check(!decidePromotion({ samples: [s(1), s(1), s(2)] }, { recipeOnly: true }).promote, 'repeated samples of one posting are not independent');
check(!decidePromotion({ samples: [s(1), s(2), s(3, 'verified', true)] }, { recipeOnly: true }).promote, 'an identity false positive blocks promotion');
check(!decidePromotion({ samples: [s(1), s(2), s(3, 'guard_violation')] }, { recipeOnly: true }).promote, 'a guard violation blocks promotion');
check(!decidePromotion({ samples: [s(1), s(2), s(3, 'unverifiable')] }, { recipeOnly: true }).promote, 'an unsettled sample blocks promotion');

console.log('\nvisual fingerprint is evidence, not identity');
check(decideVisual({ similarity: 0.95, threshold: 0.9, structuredContradicts: false }).action === 'use_as_signal', 'a stable match is a signal');
const miss = decideVisual({ similarity: 0.5, threshold: 0.9, structuredContradicts: false });
check(miss.action === 'full_flow' && miss.action === 'full_flow' && (miss as { reonboard: boolean }).reonboard === true, 'below threshold: back to the full flow and flag re-onboarding, never a new fingerprint or an expiry');
check(decideVisual({ similarity: 0.99, threshold: 0.9, structuredContradicts: true }).action === 'ignore', 'a visual match never overrides contradictory structured evidence');
