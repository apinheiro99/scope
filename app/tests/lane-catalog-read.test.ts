// tests/lane-catalog-read.test.ts — Taiga SCOPE Task #787 (Story #780): the Lane Strategy Catalog read model is a pure composition of its
// owners. Per-lane Ready/Waiting agree with the queue read models (same derivation), lifecycle/strategy/version come from the Catalog,
// revalidation cues count the owner's events, and a Blocked lane offers no Revalidate. Real migrations, throw-away DB, no network.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { setOnboardingState } from './support/lane-state-fixture.ts';
import { QUEUE_KINDS, readQueue } from '../src/onboarding-queues.ts';
import { getPoolWorkers } from '../src/onboarding-pool-workers.ts';
import { readLaneCatalog } from '../src/lane-catalog-read.ts';
import { revalidateLane } from '../src/lane-lifecycle.ts';
import { baseLaneStrategy, ensureLane, listStrategyAttempts, listUnresolvedLaneAttempts, nextLaneStrategy, transition } from '../src/lane-strategy-catalog.ts';
import { loadQueueInputs } from '../src/onboarding-queues.ts';
import { activateLaneRecipe, laneSpec } from './support/lane-recipe-fixture.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-lane-catalog-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const NOW = '2026-10-19T12:00:00.000Z';
const DISCOVERY_LANE = 'jobs.unknown.example.org';
try {
  const db = new DbDriver(join(dir, 'c.db'));
  const post = async (host: string, n: number) => {
    const id = (await enrichPosting(db, { origin: 'ats', url: `https://${host}/job/${n}`, provider: 'x', company: 'Acme', title: `Role ${n}`, snapshot: snap })).postingId!;
    await db.query('UPDATE retrieval_retries SET next_retry_at = ?, provider = ?, attempt_count = 1, first_attempt_at = ? WHERE posting_id = ?', ['2026-10-19T01:00:00.000Z', host, '2026-10-19T01:00:00.000Z', id]);
    return id;
  };
  await setOnboardingState(db, { provider: 'greenhouse-api' }, 'onboarded', { reason: 'test' });
  await post('boards.greenhouse.io', 1);
  await post('boards.greenhouse.io', 2);
  await post(DISCOVERY_LANE, 3);
  await db.query('UPDATE postings SET onboarding_hold = NULL');
  await post('jobs.unmaterialized.example.org', 9); // its lane is NOT in the Catalog: a read must not create it
  for (const l of ['greenhouse-api', DISCOVERY_LANE]) await ensureLane(db, l, NOW); // execution paths materialize lanes; the read model never does
  await ensureLane(db, 'blocked.example.org', NOW);
  await transition(db, 'blocked.example.org', 'blocked', { reason: 'external_dependency', now: NOW });

  console.log('\nCatalog rows');
  const footprint = async () => JSON.stringify(await Promise.all(['lane_strategy_catalog', 'lane_strategy_runtime', 'lane_strategy_history', 'lane_strategy_versions'].map((t) => db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`))));
  const before = await footprint();
  const page = await readLaneCatalog(db, NOW);
  for (const kind of QUEUE_KINDS) await readQueue(db, kind, NOW); await getPoolWorkers(db, NOW);
  check(await footprint() === before && !page.rows.some((r) => r.lane.includes('unmaterialized')), 'reading the Catalog, the queues and the workers writes nothing (an unknown lane stays unknown)');
  const by = (l: string) => page.rows.find((r) => r.lane === l)!;
  check(page.total === page.rows.length && page.asOf === NOW, 'one row per Catalog lane, with the read time');
  const gh = by('greenhouse-api'), lv = by(DISCOVERY_LANE), bl = by('blocked.example.org');
  check(gh?.lifecycle === 'active' && gh.route === 'execution' && gh.strategy?.kind === 'builtin' && gh.strategy.version === 1 && gh.strategy.label === 'Built-in v1', 'an Active lane shows its route and the version in force');
  check(gh.lastValidatedAt !== null && lv?.lifecycle === 'discovery' && lv.route === 'discovery' && lv.strategy === null && lv.lastValidatedAt === null, 'a Discovery lane has no strategy and no validation time');
  check(bl.lifecycle === 'blocked' && bl.route === 'none', 'a Blocked lane is routed to none');

  console.log('\nReady/Waiting agree with the queues');
  const retry = await readQueue(db, 'retry', NOW, { limit: 200 });
  const disc = await readQueue(db, 'discovery', NOW, { limit: 200 });
  check(gh.queue.ready === retry.rows.filter((r) => r.identity.lane === 'greenhouse-api' && r.status === 'ready').length && gh.queue.ready === 2, 'Ready of an active lane equals its runnable Delayed Retry rows');
  check(lv.queue.waiting === disc.rows.filter((r) => r.identity.lane === DISCOVERY_LANE && r.status === 'waiting').length && lv.queue.ready === disc.rows.filter((r) => r.identity.lane === DISCOVERY_LANE && r.status === 'ready').length && lv.queue.waiting + lv.queue.ready === 1, 'Ready and Waiting of a Discovery lane equal the ready/waiting rows of the Discovery queue (same readiness)');
  check(disc.rows.every((r) => r.status !== 'waiting' || r.nextEligibleAt !== null || !r.runnable), 'a Waiting row is literal: held rows carry the end of the hold');
  const queuePages = await Promise.all(QUEUE_KINDS.map((kind) => readQueue(db, kind, NOW, { limit: 200 })));
  const catalogLanes = new Set(page.rows.map((r) => r.lane));
  const canonicalReady = queuePages.flatMap((q) => q.rows).filter((r) => r.runnable && catalogLanes.has(r.identity.lane)).length;
  check(page.rows.reduce((n, r) => n + r.queue.ready, 0) === canonicalReady, 'Ready over all Catalog lanes equals runnable rows across all four canonical queues');

  console.log('\nRevalidation cues and actions');
  check(gh.unresolved === null, 'a lane with an untried Strategy is not Unresolved');
  check(!by('greenhouse-api').actions.find((x) => x.action === 'revalidate')!.available, 'a compiled Adapter is not offered Discovery revalidation');
  await activateLaneRecipe(db, laneSpec(DISCOVERY_LANE), NOW);
  await revalidateLane(db, DISCOVERY_LANE, { reason: 'test', now: NOW });
  const page2 = await readLaneCatalog(db, NOW);
  const gh2 = page2.rows.find((r) => r.lane === DISCOVERY_LANE)!;
  check(gh2.lifecycle === 'revalidating' && gh2.route === 'discovery' && gh2.strategy === null && gh2.unresolved === null, 'Revalidate moves a learned Strategy back to Discovery');
  const gh2q = await readQueue(db, 'discovery', NOW, { limit: 200 });
  check(gh2.queue.ready === gh2q.rows.filter((r) => r.identity.lane === DISCOVERY_LANE && r.status === 'ready').length && gh2.queue.waiting === gh2q.rows.filter((r) => r.identity.lane === DISCOVERY_LANE && r.status === 'waiting').length && gh2.queue.ready + gh2.queue.waiting === 1, 'the cohort of a revalidated learned lane counts the same as its Discovery queue rows (canonical readiness)');
  const act = (r: typeof bl, a: string) => r.actions.find((x) => x.action === a)!;
  check(!act(bl, 'revalidate').available && !!act(bl, 'revalidate').reason && act(bl, 'delete').available, 'a Blocked lane offers no Revalidate (with the reason) but can be deleted');
  check(act(gh2, 'revalidate').available && act(gh2, 'delete').available, 'a non-blocked learned lane offers both actions');

  console.log('\nTask #908: one Onboarding snapshot reads once, and the Unresolved lanes are read in bulk');
  // Make the learned lane (revalidating) Unresolved: its only option (the base strategy) already failed once.
  const base = await baseLaneStrategy(db, DISCOVERY_LANE);
  await db.query(`INSERT INTO lane_strategy_history (lane, seq, event, from_lifecycle, to_lifecycle, strategy_kind, recipe_id, reason, evidence, at)
    SELECT ?, COALESCE(MAX(seq), 0) + 1, 'strategy_attempt_failed', 'revalidating', 'revalidating', ?, ?, 'no_listing', ?, ? FROM lane_strategy_history WHERE lane = ?`,
    [DISCOVERY_LANE, base.kind, base.recipeId, JSON.stringify({ fingerprint: base.fingerprint, runId: 1 }), NOW, DISCOVERY_LANE]);
  const counted = async <T,>(f: () => Promise<T>): Promise<{ r: T; queries: number }> => {
    const raw = db.query.bind(db); let n = 0;
    (db as any).query = (...a: unknown[]) => { n++; return (raw as any)(...a); };
    try { return { r: await f(), queries: n }; } finally { delete (db as any).query; }
  };
  const all = (await readLaneCatalog(db, NOW)).rows;
  const discoveryLanes = all.filter((r) => r.lifecycle === 'discovery' || r.lifecycle === 'revalidating').map((r) => r.lane);
  const bulk = await listUnresolvedLaneAttempts(db, discoveryLanes);
  for (const lane of discoveryLanes) {
    const next = await nextLaneStrategy(db, lane);
    check(bulk.has(lane) === (next === null), `bulk Unresolved verdict of ${lane} equals nextLaneStrategy`);
    if (next === null) check(JSON.stringify(bulk.get(lane)) === JSON.stringify(await listStrategyAttempts(db, lane)), `bulk attempts of ${lane} equal listStrategyAttempts`);
  }
  const ghRow = all.find((r) => r.lane === DISCOVERY_LANE)!;
  check(ghRow.unresolved?.attempts === 1 && ghRow.unresolved.lastReason === 'no_listing', 'the catalog row of an Unresolved lane carries its attempt summary');
  const one = await counted(() => listUnresolvedLaneAttempts(db, discoveryLanes.slice(0, 1)));
  const many = await counted(() => listUnresolvedLaneAttempts(db, discoveryLanes.concat(discoveryLanes, discoveryLanes)));
  check(one.queries === many.queries && many.queries <= 4, `Unresolved reads are bounded (${one.queries} queries for 1 lane, ${many.queries} for ${discoveryLanes.length * 3}), not per lane`);
  // The Onboarding snapshot hands the catalog the workers and queue inputs it already built: same rows, fewer reads.
  const plain = await counted(() => readLaneCatalog(db, NOW));
  const workers = await getPoolWorkers(db, NOW);
  const inputs = await loadQueueInputs(db, NOW);
  const shared = await counted(() => readLaneCatalog(db, NOW, {}, { workers, queueInputs: inputs }));
  check(JSON.stringify(shared.r) === JSON.stringify(plain.r), 'a catalog built from the snapshot\'s shared workers and queue inputs equals the standalone catalog');
  check(shared.queries < plain.queries, `the shared catalog does not recompute workers/queue inputs (${shared.queries} vs ${plain.queries} reads)`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
