// tests/recipe-canary.test.ts — Taiga SCOPE Task #662: canary harness over JPMC/Oracle and Greenhouse style samples.
import { pass, fail } from './helpers.mjs';
import { runCanary } from '../src/recipe-canary.ts';
import { decidePromotion, type RecipeSpec } from '../src/provider-recipe.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const jpmc: RecipeSpec = { schemaVersion: 1, provider: 'jpmc.fa.oraclecloud.com', steps: [
  { op: 'extract', field: 'title', pattern: '<h1[^>]*>([^<]+)</h1>' },
  { op: 'signal', name: 'expired_text_explicit', contains: 'this job is no longer available' }] };
const live = (n: number, t: string) => ({ postingId: n, board: 'CX_1002', page: { text: `<h1>${t}</h1><p>Apply now</p>` }, expect: { fields: { title: t }, noSignals: ['expired_text_explicit'] } });
const gone = (n: number) => ({ postingId: n, board: 'CX_1002', page: { text: '<h1>Role</h1><p>This job is no longer available</p>' }, expect: { signals: ['expired_text_explicit'] } });

const clean = runCanary(jpmc, [live(1, 'Engineer III'), live(2, 'Analyst'), gone(3)]);
check(clean.samples.every((s) => s.outcome !== 'guard_violation') && decidePromotion(clean, { recipeOnly: true }).promote, 'JPMC/Oracle: live pages read their title with no expiry signal, a gone page shows the explicit signal; strict canary promotes');
const drift = runCanary(jpmc, [live(1, 'Engineer III'), { postingId: 2, board: 'b', page: { text: '<div>new layout</div>' }, expect: { fields: { title: 'Analyst' } } }, live(3, 'Lead')]);
check(drift.details[1].problems.includes('missing:title') && !decidePromotion(drift, { recipeOnly: true }).promote, 'a layout change is reported as a missing selector and blocks promotion');
const falseExpiry = runCanary(jpmc, [live(1, 'A'), live(2, 'B'), { ...live(3, 'C'), page: { text: '<h1>C</h1><p>This job is no longer available</p>' } }]);
check(falseExpiry.samples[2].outcome === 'guard_violation' && !decidePromotion(falseExpiry, { recipeOnly: true }).promote, 'a signal on a page known to be live is a guard-grade violation and blocks promotion');
const gh: RecipeSpec = { schemaVersion: 1, provider: 'boards.greenhouse.io', steps: [{ op: 'extract', field: 'title', jsonPath: 'title' }, { op: 'signal', name: 'closed', pattern: 'position (has been )?filled' }] };
const g = runCanary(gh, [1, 2, 3].map((n) => ({ postingId: n, board: `co${n}`, page: { text: '', json: { title: `Role ${n}` } }, expect: { fields: { title: `Role ${n}` }, noSignals: ['closed'] } })));
check(decidePromotion(g, { recipeOnly: true }).promote, 'Greenhouse: three independent boards read from structured data promote');
