// tests/architecture/lane-strategy-catalog-ownership.test.ts — guardrail for Taiga SCOPE Task #781 (Story #780).
//
// RULE: src/lane-strategy-catalog.ts is the ONLY module that writes lane_strategy_catalog / lane_strategy_history /
// lane_strategy_runtime (the v58 migration creates and backfills them, nothing else). Any other file that mutates them is a
// second owner, i.e. a parallel truth. Reads are free. The scan is textual on purpose: a write is a SQL statement naming the table.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pass, fail } from '../helpers.mjs';
import { APP_ROOT, listAppFiles } from '../support/canonical-layout.ts';

const OWNER = 'src/lane-strategy-catalog.ts';
const MIGRATION = 'db/postgres/schema.sql';
const WRITE = /\b(INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM|DROP\s+TABLE|ALTER\s+TABLE)\s+lane_strategy_(?:catalog|history|runtime)\b/gi;

/** Statements that mutate a lane_strategy_* table in `source`, as `matched text`. Exported shape for the negative fixture below. */
export const writesTo = (source: string): string[] => [...source.matchAll(WRITE)].map((m) => m[0]);

console.log('\nlane strategy catalog ownership guardrail');

const offenders: string[] = [];
let scanned = 0;
for (const rel of listAppFiles()) {
  if (!/\.(ts|mjs|js)$/.test(rel) || rel.startsWith('tests/') || rel === OWNER || rel === MIGRATION) continue;
  scanned++;
  const hits = writesTo(readFileSync(join(APP_ROOT, rel), 'utf8'));
  if (hits.length > 0) offenders.push(`${rel}: ${hits.join(' | ')}`);
}
if (offenders.length === 0) pass(`no module besides ${OWNER} (and the v58 migration) writes lane_strategy_* (${scanned} source files scanned)`);
else fail(`lane_strategy_* written outside the catalog owner:\n    ${offenders.join('\n    ')}`);

if (writesTo(readFileSync(join(APP_ROOT, OWNER), 'utf8')).length > 0) pass('the owner module does write the tables (the scan can see writes)');
else fail('the scan found no write in the owner module: the pattern is blind');

// negative fixture: the guardrail must fail for a second writer
const rogue = 'await db.query("UPDATE lane_strategy_catalog SET lifecycle = ? WHERE lane = ?", [x, y]);\nconst insert = `INSERT OR IGNORE INTO lane_strategy_runtime (lane) VALUES (?)`;';
if (writesTo(rogue).length === 2) pass('negative fixture: a UPDATE and an INSERT OR IGNORE outside the owner are both detected');
else fail('negative fixture: a rogue writer was not detected');
if (writesTo('SELECT * FROM lane_strategy_catalog c JOIN lane_strategy_runtime r ON r.lane = c.lane').length === 0) pass('reads (SELECT/JOIN) are not writes');
else fail('a read was reported as a write');

// Task #783: the Catalog COORDINATES Revalidate/Delete but never writes another module's table (owner helpers, same transaction).
const FOREIGN = /\b(INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+(provider_recipes|board_evidence|onboarding_lane_claims|lane_discovery_runs)\b/gi;
const foreign = [...readFileSync(join(APP_ROOT, OWNER), 'utf8').matchAll(FOREIGN)].map((m) => m[0]);
if (foreign.length === 0) pass('the catalog owner writes no provider_recipes / board_evidence / onboarding_lane_claims / lane_discovery_runs row itself');
else fail(`the catalog owner writes other modules' tables: ${foreign.join(' | ')}`);
if ([...'DELETE FROM provider_recipes WHERE x'.matchAll(FOREIGN)].length === 1) pass('negative fixture: a foreign-table write is detected');
else fail('negative fixture: foreign-table write not detected');

// Task #783: the Catalog is a leaf of the onboarding core. No static import path may lead from it back to itself (a Catalog that imports
// the pool/orchestrator/stores, which import the Catalog, is a cycle). Multi-owner operations live in src/lane-lifecycle.ts, above the owners.
const importsOf = (rel: string): string[] => {
  const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
  return [...readFileSync(join(APP_ROOT, rel), 'utf8').matchAll(/^\s*(?:import|export)\s[^'"]*?from\s+['"](\.[^'"]+\.ts)['"]/gm)]
    .map((m) => join(dir, m[1]).replace(/^\.\//, ''));
};
const reaches = (from: string, target: string): boolean => {
  const seen = new Set<string>();
  const walk = (f: string): boolean => importsOf(f).some((n) => n === target || (!seen.has(n) && (seen.add(n), walk(n))));
  return walk(from);
};
if (!reaches(OWNER, OWNER)) pass('the catalog owner is not on an import cycle (it imports no module that imports it back)');
else fail('lane-strategy-catalog.ts is on an import cycle: move multi-owner coordination into src/lane-lifecycle.ts');
if (reaches('src/lane-lifecycle.ts', 'src/lane-lifecycle.ts')) fail('lane-lifecycle.ts is on an import cycle');
else pass('the lifecycle coordinator is above its owners (nothing imports it back)');

// Task #784: pacing/eligibility facts live in lane_strategy_runtime, written only by the Catalog. No active runtime code may touch the old
// lane_pacing table any more (it is unread and unwritten debt, dropped at the governed cutover); the migration that created it is exempt.
const pacingOffenders: string[] = [];
for (const rel of listAppFiles()) {
  if (!/\.(ts|mjs|js)$/.test(rel) || rel.startsWith('tests/') || rel === MIGRATION) continue;
  if (/\blane_pacing\b/.test(readFileSync(join(APP_ROOT, rel), 'utf8').replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ''))) pacingOffenders.push(rel);
}
if (pacingOffenders.length === 0) pass('no active runtime code references the old lane_pacing table (comments aside)');
else fail(`lane_pacing is still referenced by: ${pacingOffenders.join(', ')}`);
const PACING_WRITE = /\b(UPDATE|INSERT\s+(?:OR\s+\w+\s+)?INTO)\s+lane_strategy_runtime\b[^;]*?\b(next_slot_at|next_eligible_at|interval_seconds|success_streak|throttle_count)\b/gis;
const pacingWriters: string[] = [];
for (const rel of listAppFiles()) {
  if (!/\.(ts|mjs|js)$/.test(rel) || rel.startsWith('tests/') || rel === OWNER || rel === MIGRATION) continue;
  if (PACING_WRITE.test(readFileSync(join(APP_ROOT, rel), 'utf8'))) pacingWriters.push(rel);
  PACING_WRITE.lastIndex = 0;
}
if (pacingWriters.length === 0) pass('only the Catalog owner writes the pacing columns of lane_strategy_runtime');
else fail(`pacing columns written outside the Catalog: ${pacingWriters.join(', ')}`);
