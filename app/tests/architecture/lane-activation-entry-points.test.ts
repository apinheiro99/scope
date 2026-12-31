// tests/architecture/lane-activation-entry-points.test.ts — guardrail for Taiga SCOPE Task #791 (Story #780).
// RULE: a lane becomes Active with a recipe only through the Catalog owner, and the recipe-activation entry points are a closed list.
// Adding a caller of one of them (or a raw `provider_recipes ... status = 'active'` write) fails here until it is reviewed against
// the Discovery-proof contract: automatic activation needs a finalized run-bound proof, a lane Strategy is activated only by activateLaneStrategy.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pass, fail } from '../helpers.mjs';
import { APP_ROOT, listAppFiles } from '../support/canonical-layout.ts';

// entry point -> the ONLY files allowed to call it (definition files excluded)
const ENTRY_POINTS: Record<string, string[]> = {
  'promoteWithStrategy': ['src/lane-strategy-catalog.ts'],
  'reconcileLaneStrategy': ['src/lane-strategy-catalog.ts', 'src/provider-recipe-store.ts'],
  'activateLaneStrategy': ['src/onboarding-orchestrator.ts'], // submitted Strategy, run-bound proof, after finishDiscoveryRun
  'settleCanary': ['src/onboarding-recovery.ts'], // board recipes only; a lane-level recipe is never activated by a status move
  'rollbackRecipe': ['src/onboarding-recovery.ts'], // returns an old fingerprint: the Catalog demands fresh proof
};
const RAW_ACTIVE = /UPDATE\s+provider_recipes\s+SET\s+status\s*=\s*'active'/g;
const RAW_OWNER = new Set(['src/provider-recipe-store.ts']);
const DEFS = new Set(['src/provider-recipe-store.ts', 'src/lane-strategy-catalog.ts']);

console.log('\nlane activation entry points guardrail');
const offenders: string[] = [];
let scanned = 0;
for (const rel of listAppFiles()) {
  if (!/\.(ts|mjs)$/.test(rel) || rel.startsWith('tests/') || rel.startsWith('web/')) continue;
  scanned++;
  const text = readFileSync(join(APP_ROOT, rel), 'utf8');
  for (const [name, allowed] of Object.entries(ENTRY_POINTS)) {
    const calls = [...text.matchAll(new RegExp(`(?<!function\\s)(?<!const\\s)\\b${name}\\(`, 'g'))].length;
    if (calls > 0 && !allowed.includes(rel) && !(DEFS.has(rel) && rel.includes(defOf(name)))) offenders.push(`${rel}: ${name}()`);
  }
  if (!RAW_OWNER.has(rel) && RAW_ACTIVE.test(text)) offenders.push(`${rel}: raw provider_recipes status='active' write`);
  RAW_ACTIVE.lastIndex = 0;
}
function defOf(name: string): string {
  return name === 'promoteWithStrategy' || name === 'reconcileLaneStrategy' ? 'lane-strategy-catalog' : 'provider-recipe-store';
}
if (offenders.length === 0) pass(`recipe/lane activation entry points are the closed list (${scanned} source files scanned)`);
else fail(`unreviewed lane-activation entry point:\n    ${offenders.join('\n    ')}`);
const neg = "await activateLaneStrategy(db, spec, now, proof); await db.exec(\"UPDATE provider_recipes SET status = 'active' WHERE id = 1\")";
if (/\bactivateLaneStrategy\(/.test(neg) && new RegExp(RAW_ACTIVE.source).test(neg)) pass('negative fixture: a new activation caller and a raw activation write are detected');
else fail('negative fixture was not detected');
