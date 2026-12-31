// tests/architecture/lane-shadow-retired.test.ts — guardrail for Taiga SCOPE Task #838 (Story #836, Issue #832).
//
// RULES: (1) provider_onboarding no longer exists: no production source names the table (only the historical migrations that created and
// retired it do); (2) the lane-state shadow bridges (recordLegacyState, repairLegacyLanes, syncLaneFromLegacy, reopenLaneShadow,
// deleteLaneShadow, lifecycleFromLegacy, setOnboardingState) are gone from production code; (3) board_evidence has ONE writer,
// src/board-evidence-store.ts. Lane trust is derived from the Catalog, never stored a second time.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pass, fail } from '../helpers.mjs';
import { APP_ROOT, listAppFiles } from '../support/canonical-layout.ts';

const MIGRATION = 'db/postgres/schema.sql';
const BOARD_OWNER = 'src/board-evidence-store.ts';
const TABLE = /\bprovider_onboarding\b(?!_)/;
const BRIDGES = /\b(recordLegacyState|repairLegacyLanes|syncLaneFromLegacy|reopenLaneShadow|deleteLaneShadow|lifecycleFromLegacy|setOnboardingState)\b/;
const BOARD_WRITE = /\b(INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+board_evidence\b/gi;

export const namesShadow = (source: string): boolean => TABLE.test(source) || BRIDGES.test(source);
export const writesBoardEvidence = (source: string): string[] => [...source.matchAll(BOARD_WRITE)].map((m) => m[0]);

console.log('\nlane-state shadow retired guardrail');

const production = listAppFiles().filter((rel) => /\.(ts|tsx|mjs|js)$/.test(rel) && !rel.startsWith('tests/') && rel !== MIGRATION);
const shadow: string[] = [];
const rogue: string[] = [];
for (const rel of production) {
  const src = readFileSync(join(APP_ROOT, rel), 'utf8');
  if (namesShadow(src)) shadow.push(rel);
  if (rel !== BOARD_OWNER && writesBoardEvidence(src).length > 0) rogue.push(rel);
}
if (shadow.length === 0) pass(`no production source names provider_onboarding or a shadow bridge (${production.length} files scanned; migrations excluded)`);
else fail(`lane-state shadow still referenced:\n    ${shadow.join('\n    ')}`);
if (rogue.length === 0) pass(`only ${BOARD_OWNER} writes board_evidence`);
else fail(`board_evidence written outside its owner:\n    ${rogue.join('\n    ')}`);
if (writesBoardEvidence(readFileSync(join(APP_ROOT, BOARD_OWNER), 'utf8')).length >= 3) pass('the owner module does write the table (the scan can see writes)');
else fail('the scan found no write in the board evidence owner: the pattern is blind');

// negative fixtures: the guardrail must fail for a regression
if (namesShadow('SELECT state FROM provider_onboarding WHERE board IS NULL') && namesShadow('await syncLaneFromLegacy(db, lane)') && namesShadow('setOnboardingState(db, scope, "canary")')) pass('negative fixture: the table and the bridges are detected');
else fail('negative fixture: a shadow reference was not detected');
if (!namesShadow("runtime_settings key provider_onboarding_gate_enabled")) pass('the unrelated policy key provider_onboarding_gate_enabled is not a shadow reference');
else fail('the policy key was reported as a shadow reference');
if (writesBoardEvidence('db.query("UPDATE board_evidence SET state = ?")').length === 1 && writesBoardEvidence('SELECT * FROM board_evidence').length === 0) pass('negative fixture: a second writer is detected, reads are not');
else fail('negative fixture: board_evidence write detection is wrong');
