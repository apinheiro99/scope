// tests/architecture/onboarding-readiness-ownership.test.ts — guardrail for Taiga SCOPE Task #886 (Story #885, Issue #884).
//
// RULE: src/onboarding-readiness.ts owns "executable now" (Ready vs Waiting) for Onboarding work. A production module that
// derives eligibility itself (isRunnable on a PickCandidate, eligibleLanes, or a separate timing shadow) is a
// second owner: it can disagree with the scheduler under the same DB snapshot (the Issue #884 contradiction). Each symbol below
// may be used only by the modules listed, each with its reason. A new use fails here and must go through onboarding-readiness.ts
// (readReadiness/dueStateOf/pendingByLane) or be added to the list with an explicit reason in review.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pass, fail } from '../helpers.mjs';
import { APP_ROOT, listAppFiles } from '../support/canonical-layout.ts';

const GUARDED: { name: string; pattern: RegExp; allowed: Record<string, string> }[] = [
  { name: 'isRunnable(', pattern: /\bisRunnable\(/g, allowed: {
    'src/onboarding-strategy.ts': 'defines only the generic pickOrder helper; worker claimability belongs to onboarding-readiness.ts',
  } },
  { name: 'eligibleLanes', pattern: /\beligibleLanes\b/g, allowed: {
    'src/onboarding-orchestrator.ts': 'defines the scheduler eligibility the dispatcher itself executes',
    'src/onboarding-orchestrator-run.ts': 'the dispatcher: it IS the scheduler consumer',
    'src/onboarding-readiness.ts': 'the owner',
    'src/onboarding-pool.ts': 'status counter naming only (no eligibility derivation)',
  } },
];

console.log('\nonboarding readiness ownership guardrail');
const files = listAppFiles().filter((rel) => /\.(ts|mjs|js)$/.test(rel) && !rel.startsWith('tests/') && rel.startsWith('src/'));
const sources = new Map(files.map((rel) => [rel, readFileSync(join(APP_ROOT, rel), 'utf8').replace(/\/\/.*$/gm, '')]));

for (const g of GUARDED) {
  const users = [...sources].filter(([, text]) => text.match(g.pattern)).map(([rel]) => rel);
  const rogue = users.filter((rel) => !(rel in g.allowed));
  if (rogue.length === 0) pass(`${g.name}: used only by the declared owners/consumers (${users.length} files)`);
  else fail(`${g.name} used outside the readiness owner/allowlist: ${rogue.join(', ')}`);
  const stale = Object.keys(g.allowed).filter((rel) => !users.includes(rel));
  if (stale.length === 0) pass(`${g.name}: every allowlist entry is still used`);
  else fail(`${g.name}: stale allowlist entries (remove them): ${stale.join(', ')}`);
}

// negative fixture: a new consumer file would be flagged
const rogueSource = 'const ok = isRunnable(cand, now) && (await eligibleLanes(db, now)).includes(lane);';
if (GUARDED.every((g) => (g.pattern.lastIndex = 0, g.pattern.test(rogueSource)))) pass('negative fixture: the patterns catch a rogue derivation');
else fail('negative fixture: the patterns are blind');
