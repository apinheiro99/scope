import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DbDriver } from '../src/db/driver.ts';
import { ensureLane, nextLaneStrategy, routeOf } from '../src/lane-strategy-catalog.ts';
import { handoffHeavyStrategy } from '../src/heavy-strategy-handoff.ts';
import { specFingerprint } from '../src/strategy-fingerprint.ts';
import { pass, fail, rmSync } from './helpers.mjs';
const check = (ok: boolean, what: string) => ok ? pass(what) : fail(what);

const dir = mkdtempSync(join(tmpdir(), 'scope-heavy-handoff-'));
try {
  const db = new DbDriver(join(dir, 'h.db'));
  const lane = 'jobs.example.org';
  const now = '2026-12-02T00:00:00.000Z';
  await ensureLane(db, lane, now);
  const spec = { schemaVersion: 1, provider: lane, steps: [{ op: 'extract' as const, field: 'title', pattern: '<h1[^>]*>([^<]+)</h1>' }] };
  const fp = specFingerprint(JSON.stringify(spec));
  const evidence = { rung: 'rendered_dom', stage: 'webkit', signal: 'title_match', outcome: 'verified', httpStatus: 200, finalUrl: null, expiryEvidence: false, needsVision: false, recipe: { fingerprint: fp }, recipeReading: { signals: [], missing: [] } } as any;

  const result = await handoffHeavyStrategy(db, lane, spec, evidence, now);
  const next = await nextLaneStrategy(db, lane);
  check(result.ok && result.fingerprint === fp && next?.fingerprint === fp, 'a proven deterministic Heavy Strategy is handed to the canonical Strategy Catalog queue');
  check((await routeOf(db, lane)) === 'discovery', 'Heavy handoff never activates the lane directly; normal Discovery still owns proof/activation');
  check(Number((await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM provider_recipes WHERE provider = ?", [lane]))[0].n) === 0, 'handoff does not manufacture an active runtime recipe');

  const bad = await handoffHeavyStrategy(db, 'other.example.org', { ...spec, provider: 'other.example.org' }, { ...evidence, recipe: { fingerprint: fp }, recipeReading: { signals: [], missing: ['title'] } }, now);
  check(!bad.ok && bad.error === 'heavy_strategy_reading_not_proven', 'Heavy cannot hand off a Strategy whose own rendered reading was incomplete');
  await db.close();
} finally { rmSync(dir, { recursive: true, force: true }); }
