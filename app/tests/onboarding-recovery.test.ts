// tests/onboarding-recovery.test.ts — Taiga SCOPE Task #685: slow cadence, external-dependency re-probe, Discovery with strict
// promotion (and the guard false-positive block), rollback on unhealthy strategy evidence. Real migrations, throw-away DB.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { getOnboardingState, setOnboardingState } from './support/lane-state-fixture.ts';
import { resolveStrategy } from '../src/onboarding-strategy.ts';
import { nextIntervalSeconds, readRetryPolicy } from '../src/retrieval-retry-config.ts';
import { collectRecipeOutcomes, discoverRecipes, reprobeBlocked, repairContentHolds, rollbackIfUnhealthy, runStrategyHealth, splitHeldOut } from '../src/onboarding-recovery.ts';
import { RETRIEVAL_SNAPSHOT_METHOD } from '../src/retrieval-retry-worker.ts';
import { getActiveRecipe, retireRecipe } from '../src/provider-recipe-store.ts';
import { activateLaneRecipe, laneSpec } from './support/lane-recipe-fixture.ts';
import { peekRouteOf } from '../src/lane-strategy-catalog.ts';
import { proposeRecipe } from '../src/recipe-proposer.ts';
import { runCanary } from '../src/recipe-canary.ts';
import { decidePromotion } from '../src/provider-recipe.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-recovery-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const NOW = '2026-10-15T12:00:00.000Z';
try {
  const db = new DbDriver(join(dir, 'r.db'));
  console.log('\nexternal dependency re-probe');
  await setOnboardingState(db, { provider: 'bot.example.org' }, 'blocked', { reason: 'external_dependency' });
  await db.query("UPDATE lane_strategy_catalog SET lifecycle_changed_at='2026-10-15T00:00:00.000Z' WHERE lane='bot.example.org'");
  check((await reprobeBlocked(db, NOW, async () => false))[0]?.recovered === false && (await getOnboardingState(db, 'bot.example.org'))?.state === 'blocked', 'a still-red dependency stays blocked and is re-probed later');
  check((await reprobeBlocked(db, NOW, async () => true)).length === 0, 'a failed re-probe restarts the cadence: the lane is not probed again inside the interval');
  const green = await reprobeBlocked(db, new Date(Date.parse(NOW) + 7 * 3_600_000).toISOString(), async () => true);
  check(green[0]?.recovered === true && (await getOnboardingState(db, 'bot.example.org'))?.state === 'pending', 'a green re-probe returns the lane to Discovery (automatic Recovery) without a human');

  console.log('\nDiscovery: strict promotion and the guard block');
  const gone = ['This position is no longer available. It has been filled by another candidate and applications are closed.',
    'Sorry, this position is no longer available. It has been filled by another candidate and applications are closed.',
    'Notice: this position is no longer available. It has been filled by another candidate and applications are closed.'];
  const live = ['Senior Engineer. Build distributed systems with our platform team and ship weekly releases to customers.',
    'Data Analyst. Analyse product metrics and partner with design on experiments for the growth team.',
    'Product Designer. Own end to end flows and run research with customers across the web application.'];
  const samples = [...gone.map((text) => ({ label: 'gone' as const, text })), ...live.map((text) => ({ label: 'live' as const, text }))];
  const prop = proposeRecipe('disc.example.org', samples);
  check(prop.spec !== null, 'a draft is proposed blind from labelled evidence');
  const mkSamples = (liveWithSignal: boolean) => [
    ...gone.map((text, i) => ({ postingId: i + 1, board: null, page: { text }, expect: { signals: ['expired_text'] } })),
    ...live.map((text, i) => ({ postingId: i + 10, board: null, page: { text: liveWithSignal && i === 0 ? text + ' ' + gone[0] : text }, expect: { noSignals: ['expired_text'] } })),
  ];
  check(decidePromotion(runCanary(prop.spec!, mkSamples(false)), { recipeOnly: true }).promote === true, 'a clean canary over distinct samples promotes under the strict decision');
  const guarded = decidePromotion(runCanary(prop.spec!, mkSamples(true)), { recipeOnly: true });
  check(guarded.promote === false && /guard_violation/.test(guarded.reason), 'a live page showing the expiry signal is a guard violation: promotion is blocked');

  console.log('\nrollback on unhealthy strategy evidence');
  const d1 = await activateLaneRecipe(db, laneSpec('disc.example.org', 'a'), NOW);
  await activateLaneRecipe(db, laneSpec('disc.example.org', 'b'), NOW);
  const active = (await getActiveRecipe(db, 'disc.example.org', ''))!;
  const evidence = (bad: boolean) => ({ recipeId: active.id, version: active.version, bad });
  check(!(await rollbackIfUnhealthy(db, 'disc.example.org', '', [evidence(true), evidence(true)], NOW)).rolledBack, 'two bad outcomes are not enough evidence');
  const rb = await rollbackIfUnhealthy(db, 'disc.example.org', '', [evidence(false), evidence(true), evidence(true), evidence(true)], NOW);
  check(rb.rolledBack && (await getActiveRecipe(db, 'disc.example.org', ''))?.id === d1.id, 'three consecutive bad outcomes roll back to the previous active recipe');

  console.log('\nfirst-version unhealthy recipe has no fallback: retired, scope returns to Discovery');
  await activateLaneRecipe(db, laneSpec('first.example.org'), NOW);
  const fa = (await getActiveRecipe(db, 'first.example.org', ''))!;
  const fev = [1, 2, 3].map(() => ({ recipeId: fa.id, version: fa.version, bad: true }));
  const frb = await rollbackIfUnhealthy(db, 'first.example.org', '', fev, NOW);
  check(frb.rolledBack, 'three bad outcomes retire the only version even without a previous one');
  check((await getActiveRecipe(db, 'first.example.org', '')) === null, 'no active recipe remains for the scope');
  const fr = (await db.query<{ status: string; retired_reason: string }>('SELECT status, retired_reason FROM provider_recipes WHERE id = ?', [fa.id]))[0];
  check(fr.status === 'retired' && /no_previous_active_version/.test(fr.retired_reason), 'the bad recipe is retired with an auditable reason');
  const fs = resolveStrategy({ lane: 'first.example.org', laneRecipe: null, builtInRead: false, builtInFetch: false, laneState: 'pending', route: 'discovery' });
  check(fs.group === 'discovery' && fs.read.method === 'none', 'resolver sends the scope back to Discovery');

  console.log('\nheld-out canary, (lane, board) key and wired strategy health');
  const split = splitHeldOut([...Array(6)].map((_, i) => ({ label: i < 3 ? 'live' : 'gone', postingId: i + 1, text: 't' })));
  const ids = (xs: { postingId: number }[]) => new Set(xs.map((x) => x.postingId));
  check([...ids(split.proposal)].every((i) => !ids(split.canary).has(i)) && split.canary.length > 0, 'proposal and canary samples are distinct postings (held-out)');
  const goneTexts = [0, 1, 2, 3, 4, 5].map((i) => `Variant ${i}: this position is no longer available. It has been filled by another candidate and applications are closed.`);
  const liveTexts = [0, 1, 2, 3, 4, 5].map((i) => `Role ${i} engineer. Build distributed systems number ${i} with our platform team and ship weekly releases to customers every sprint.`);
  const seedPosting = async (url: string, label: 'gone' | 'live', text: string) => {
    const id = (await enrichPosting(db, { origin: 'ats', url, provider: 'x', company: 'Acme', title: text.slice(0, 12), snapshot: snap })).postingId!;
    const src = (await db.query<{ id: number }>('SELECT MIN(id) AS id FROM posting_sources WHERE posting_id = ?', [id]))[0].id;
    if (label === 'gone') await db.query("UPDATE retrieval_retries SET status='expired', next_retry_at=NULL, evidence=? WHERE posting_id = ?", [JSON.stringify({ ladder: { expiryEvidence: true, excerpt: text } }), id]);
    else await db.query("INSERT INTO posting_snapshots (posting_source_id, content_type, source_method, payload, payload_hash, capture_status, captured_at) VALUES (?, 'application/json', ?, ?, ?, 'success', ?)", [src, `${RETRIEVAL_SNAPSHOT_METHOD}:test`, JSON.stringify({ page: { text } }), `h${id}`, NOW]);
    return id;
  };
  for (let i = 0; i < 6; i++) { await seedPosting(`https://careers.example-co.com/g${i}`, 'gone', goneTexts[i]); await seedPosting(`https://careers.example-co.com/l${i}`, 'live', liveTexts[i]); }
  // the resolver is board recipe > LANE recipe > built-in: an active lane recipe covers boards without an override
  const laneOnly = await activateLaneRecipe(db, { schemaVersion: 1, provider: 'careers.example-co.com', steps: [{ op: 'extract', field: 'title', pattern: '(engineer)' }, { op: 'signal', name: 'expired_text', contains: 'no longer available at all' }] }, NOW);
  const covered = await discoverRecipes(db, NOW);
  check(!covered.some((f) => f.host === 'careers.example-co.com'), 'an active lane recipe covers the boards: no redundant per-board recipe is proposed');
  await retireRecipe(db, laneOnly.id, 'test', NOW);
  // #663 path, explicit: raw evidence only, no strategy -> proposal -> held-out canary -> strict promotion -> Known/Execution.
  const HOST = 'careers.example-co.com';
  const pre = resolveStrategy({ lane: HOST, laneRecipe: null, builtInRead: false, builtInFetch: false, laneState: 'pending', route: 'discovery' });
  check((await getActiveRecipe(db, HOST, '')) === null && pre.read.method === 'none' && pre.group === 'discovery',
    '#663 start: raw evidence only, NO strategy exists (read none, Discovery)');
  const recipesBefore = (await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM provider_recipes'))[0].n;
  const found = await discoverRecipes(db, NOW);
  check(!found.some((f) => f.host === HOST && f.board === '') && (await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM provider_recipes'))[0].n === recipesBefore,
    'Task #893: discovery never proposes a lane-level recipe draft (a lane Strategy is submitted and proven, board scopes only here): no result, no row');
  // The lane Strategy path: a submitted Strategy proven by a Discovery run becomes the active lane recipe (fixture = the real submit -> proof -> activate chain).
  const promotedRecipe = await activateLaneRecipe(db, { schemaVersion: 1, provider: HOST, steps: [{ op: 'extract', field: 'title', pattern: '(engineer)' }, { op: 'signal', name: 'expired_text', contains: 'no longer available at all' }] }, NOW);
  const post = resolveStrategy({ lane: HOST, laneRecipe: { id: promotedRecipe.id, version: promotedRecipe.version }, builtInRead: false, builtInFetch: false, laneState: 'pending', route: await peekRouteOf(db, HOST) });
  check(promotedRecipe.promotedBy === 'auto:discovery_ladder' && post.read.method === 'recipe' && post.read.hit === 'lane',
    'the proven lane Strategy resolves as Known (recipe, lane hit)');
  // wired trigger: real liveness events attributed to the active recipe drive the rollback
  const act = await getActiveRecipe(db, 'careers.example-co.com', '');
  const pid = (await db.query<{ posting_id: number }>("SELECT posting_id FROM posting_sources WHERE canonical_url LIKE '%example-co.com/g0'"))[0].posting_id;
  if (act) {
    const ev = JSON.stringify({ ladder: { recipe: { id: act.id, version: act.version } } });
    await db.query("INSERT INTO liveness_events (posting_id, result, code, reason, checked_at, evidence) VALUES (?, 'expired', 'expired_text_explicit', 'r', ?, ?)", [pid, NOW, ev]);
    await db.query("INSERT INTO liveness_events (posting_id, result, code, reason, checked_at, evidence) VALUES (?, 'active', 'retrieval_verified', 'r', ?, NULL)", [pid, NOW]);
  }
  const outs = await collectRecipeOutcomes(db);
  check(outs.some((o) => o.bad && o.recipeId === act?.id), 'a recipe-attributed expiry later contradicted by an active event is read as a bad outcome');
  const health = await runStrategyHealth(db, NOW);
  check(health.every((h) => h.rolledBack === false), 'one bad outcome is not enough: strategy health does not roll back on thin evidence');
  console.log('\ncontent repair: V5 is never a parking state');
  const mkc = async (n: number, hold: string, verifiedAt: string) => {
    const id = (await enrichPosting(db, { origin: 'ats', url: `https://content.example.org/j/${n}`, provider: 'x', company: 'Acme', title: `C${n}`, snapshot: snap })).postingId!;
    await db.query('DELETE FROM retrieval_retries WHERE posting_id = ?', [id]);
    await db.query('UPDATE postings SET onboarding_hold = ? WHERE id = ?', [hold, id]);
    await db.query("INSERT INTO liveness_events (posting_id, result, code, reason, checked_at) VALUES (?, 'active', 'retrieval_verified', 't', ?)", [id, verifiedAt]);
    return id;
  };
  const oldDesc = await mkc(1, 'description_insufficient', '2026-10-13T00:00:00.000Z');
  const oldCo = await mkc(2, 'company_noncanonical', '2026-10-13T00:00:00.000Z');
  const fresh = await mkc(3, 'description_insufficient', '2026-10-15T11:59:30.000Z'); // verified 30 s ago: inside the first derived backoff step
  const repaired = await repairContentHolds(db, NOW);
  check(repaired.includes(oldDesc) && repaired.includes(oldCo) && !repaired.includes(fresh), 'held content rows past their derived backoff get a fresh retrieval record; a just-verified one waits');
  check((await db.query<{ h: string }>('SELECT onboarding_hold AS h FROM postings WHERE id = ?', [oldDesc]))[0].h === 'description_insufficient', 'the hold is not cleared by the repair itself (the worker re-evaluates)');
  check((await repairContentHolds(db, NOW)).length === 0, 'idempotent: an open record is not re-registered');
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
