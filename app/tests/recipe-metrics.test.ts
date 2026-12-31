// tests/recipe-metrics.test.ts — Task #662: per-recipe metrics come from persisted ladder evidence.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { recordLivenessEvent } from '../src/liveness-store.ts';
import { recipeMetrics } from '../src/recipe-metrics.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-recipe-metrics-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
try {
  const db = new DbDriver(join(dir, 'm.db'));
  check((await recipeMetrics(db)).length === 0, 'no evidence with a recipe: no metrics');
  const mk = async (n: number) => (await enrichPosting(db, { origin: 'ats', url: `https://jobs.example.org/${n}`, provider: 'x', company: 'Acme', title: `Role ${n}`, snapshot: snap })).postingId!;
  const ev = (diagnosis: string) => ({ rung: 'rendered_dom', stage: 'firefox', signal: 's', outcome: 'verified', httpStatus: 200, finalUrl: null, expiryEvidence: false, needsVision: false, recipe: { id: 7, version: 2 }, diagnosis });
  for (const [i, d] of ['ok', 'ok', 'expired', 'selector_missing'].entries()) {
    await recordLivenessEvent(db, { postingId: await mk(i + 1), result: 'active', code: 'retrieval_verified', reason: 'x', evidence: ev(d) as never });
  }
  const m = await recipeMetrics(db);
  check(m.length === 1 && m[0].recipeId === 7 && m[0].version === 2 && m[0].total === 4, 'one recipe version with four reads');
  check(m[0].byDiagnosis.ok === 2 && m[0].byDiagnosis.selector_missing === 1 && m[0].understoodRate === 0.75, 'diagnosis breakdown and understood rate (drift signal)');
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
