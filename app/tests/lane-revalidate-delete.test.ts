// tests/lane-revalidate-delete.test.ts — Taiga SCOPE Task #783 (Story #780): Revalidate and Delete are authoritative lane operations
// fenced by current_run_id. Stale Discovery work (finisher, promotion, checkpoint resume, a step in flight) affects nothing; Execution in
// flight is never killed and cannot promote; Delete is a destructive zero-knowledge reset that keeps postings.
import { laneSpec, strategyEvidence } from './support/lane-recipe-fixture.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { getOnboardingState, setOnboardingState } from './support/lane-state-fixture.ts';
import { createDraft } from '../src/provider-recipe-store.ts';
import { ensureLane } from '../src/lane-strategy-catalog.ts';
import { submitLaneStrategy } from '../src/lane-strategy-submission.ts';
import { RECIPE_SCHEMA_VERSION, type RecipeSpec } from '../src/provider-recipe.ts';
import { beginDiscoveryRun, finishDiscoveryRun, getLane, listVersions, promoteWithStrategy, RevokedProofError, routeOf } from '../src/lane-strategy-catalog.ts';
import { deleteLane, revalidateLane } from '../src/lane-lifecycle.ts';
import { advanceLane, executePosting, getRun, getRunningRun, knownExecutionPostings, type OrchestratorDeps } from '../src/onboarding-orchestrator.ts';
import { runOrchestratorPass } from '../src/onboarding-orchestrator-run.ts';
import { claimLane } from '../src/onboarding-claims.ts';
import { runRetryCycle } from '../src/retrieval-retry-worker.ts';
import type { LadderOutcome } from '../src/retrieval-ladder.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-lane-revalidate-'));
const LANE = 'gen.example.org';
const NOW = '2026-10-19T12:00:00.000Z';
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const page = { structured: true, titles: ['x'], textLength: 400, descriptionLength: 400, text: 'A real description of the job.', description: 'A real description of the job. '.repeat(10), descriptionSource: 'json-ld', company: 'Acme' };

async function fresh(name: string) {
  const db = new DbDriver(join(dir, `${name}.db`));
  let cur: { fingerprint: string; spec: RecipeSpec } | undefined;
  const retrieve = async (req: { posting: { url: string } }): Promise<LadderOutcome> =>
    ({ accepted: true, stage: 'http', retrievalUrl: req.posting.url, attempts: [], outcome: 'verified', reason: 'title_match', page, evidence: strategyEvidence(cur) } as unknown as LadderOutcome);
  const deps = (during?: () => Promise<void>): OrchestratorDeps => ({
    db, now: () => new Date(), log: () => undefined,
    execute: async ({ lanes, postingIds, strategy }) => {
      cur = strategy;
      if (during) await during();
      await runRetryCycle({ db, providers: lanes, postingIds, now: () => new Date(Date.now() + 3_600_000), retrieve: retrieve as never, log: () => undefined });
    },
  });
  for (let i = 1; i <= 12; i++) await enrichPosting(db, { origin: 'ats', url: `https://${LANE}/${i}`, provider: 'x', company: 'Acme', title: `Role ${i}`, snapshot: snap });
  const recipe = async (board?: string) => {
    if (!board) { await ensureLane(db, LANE, NOW); const s = await submitLaneStrategy(db, LANE, laneSpec(LANE), 'test', NOW); if (!s.ok) throw new Error(s.error); return s; }
    const r = await createDraft(db, { schemaVersion: RECIPE_SCHEMA_VERSION, provider: LANE, ...(board ? { board } : {}), steps: [{ op: 'fetch' }, { op: 'extract' }] }, 'test', NOW); if (!r.ok) throw new Error(r.error); return r.value; };
  /** A generic lane made Active the real way: a submitted Strategy executed and proven by a clean ladder. */
  const activeLane = async () => { await recipe(); await runOrchestratorPass(deps()); };
  const n = async (sql: string, p: unknown[] = []) => Number((await db.query<{ n: number }>(sql, p))[0].n);
  return { db, deps, recipe, activeLane, n };
}

try {
  console.log('\nRevalidate: the lane stops being Execution at once');
  {
    const t = await fresh('reval');
    await t.activeLane();
    const v1 = (await listVersions(t.db, LANE))[0];
    check((await getLane(t.db, LANE))!.lifecycle === 'active' && (await routeOf(t.db, LANE)) === 'execution', 'precondition: the lane is Active and routes Execution');
    await claimLane(t.db, LANE, 'w1', NOW, 3600);
    const e = await revalidateLane(t.db, LANE, { reason: 'operator', now: NOW });
    check(e.lifecycle === 'revalidating' && (await routeOf(t.db, LANE)) === 'discovery', 'one call makes the lane Revalidating and non-Execution');
    check((await knownExecutionPostings(t.db, LANE, '2099-01-01T00:00:00.000Z')).length === 0, 'new Execution pickups are refused for the lane');
    const vs = await listVersions(t.db, LANE);
    check(vs.length === 1 && vs[0].id === v1.id && vs[0].status === 'invalidated' && e.currentVersionId === null, 'the strategy version is invalidated for routing, its history survives');
    check(await t.n('SELECT COUNT(*) AS n FROM onboarding_lane_claims WHERE provider = ?', [LANE]) === 0, 'the lane Discovery claim is revoked');
    check((await getOnboardingState(t.db, LANE))?.state === 'in_review', 'the legacy shadow is reopened in the same unit');
    await revalidateLane(t.db, LANE, { now: NOW });
    const ev = (await t.db.query<{ evidence: string }>("SELECT evidence FROM lane_strategy_history WHERE lane = ? AND event = 'lane_revalidated' ORDER BY seq", [LANE])).map((r) => JSON.parse(r.evidence).count);
    check(ev.join() === '1,2', 'each Revalidate is one history event with an incrementing count (no case workflow)');
    await t.db.close();
  }

  console.log('\nRevalidate: a blocked lane is refused; an unknown lane is created Revalidating');
  {
    const t = await fresh('edge');
    await setOnboardingState(t.db, { provider: 'blk.example.org' }, 'blocked', { reason: 'human' });
    let refused = false;
    try { await revalidateLane(t.db, 'blk.example.org'); } catch { refused = true; }
    check(refused && (await getLane(t.db, 'blk.example.org'))!.lifecycle === 'blocked', 'Revalidate on a Blocked lane is refused and changes nothing');
    check((await revalidateLane(t.db, 'new.example.org')).lifecycle === 'revalidating', 'an unknown lane is created and Revalidating');
    check((await deleteLane(t.db, 'never.example.org')) === false, 'Delete of an unknown lane is a no-op (false)');
    await t.db.close();
  }

  console.log('\nstale Discovery work cannot resurrect an invalidated strategy');
  {
    const t = await fresh('stale');
    await t.activeLane(); // learned Strategy, Active on version 1
    const run = await beginDiscoveryRun(t.db, LANE, 501, NOW);
    await revalidateLane(t.db, LANE, { now: NOW });
    const fin = await finishDiscoveryRun(t.db, LANE, run, NOW, 'proved');
    check(!fin.applied && fin.reason === 'no_current_run', 'the stale finisher is a compare-and-set against current_run_id: it applies nothing');
    let revoked = false;
    try { await promoteWithStrategy(t.db, LANE, { proof: run, now: NOW }); } catch (e) { revoked = e instanceof RevokedProofError; }
    check(revoked, 'a promotion carrying the revoked run is refused (RevokedProofError)');
    await setOnboardingState(t.db, { provider: LANE }, 'onboarded', { reason: 'late', proof: run });
    const lane = (await getLane(t.db, LANE))!;
    check(lane.lifecycle === 'revalidating' && (await getOnboardingState(t.db, LANE))?.state === 'in_review' && (await listVersions(t.db, LANE))[0].status === 'invalidated',
      'the late legacy write with the revoked proof changes nothing: still Revalidating, not onboarded, version still invalidated');
    // a run started AFTER the Revalidate may re-prove it
    const fresh2 = await beginDiscoveryRun(t.db, LANE, 502, NOW);
    await finishDiscoveryRun(t.db, LANE, fresh2, NOW, 'proved');
    await setOnboardingState(t.db, { provider: LANE }, 'onboarded', { reason: 'reproved', proof: fresh2 });
    check((await getLane(t.db, LANE))!.lifecycle === 'active', 'only a run started after the Revalidate can re-prove the strategy');
    // Execution in flight finishes without any promotion authority
    await revalidateLane(t.db, LANE, { now: NOW });
    await executePosting(t.deps(), LANE, 1);
    check((await getLane(t.db, LANE))!.lifecycle === 'revalidating', 'Execution in flight is not killed and cannot promote or change the learned lane');
    await t.db.close();
  }

  console.log('\nin-flight Discovery step and stale checkpoint');
  {
    const t = await fresh('flight');
    await t.recipe();
    // Revalidate lands while the step is inside its network boundary
    const out = await advanceLane(t.deps(async () => { await revalidateLane(t.db, LANE, { now: NOW }); }), LANE);
    const r1 = (await getRun(t.db, 1))!;
    check(out.action === 'skipped' && out.reason === 'run_revoked' && r1.status === 'stopped' && r1.stopReason === 'run_revoked', 'a step already in flight is dropped after Revalidate: no results applied, run revoked');
    check(await t.n("SELECT COUNT(*) AS n FROM lane_discovery_run_steps WHERE run_id = 1 AND status = 'done'") === 0 && (await getOnboardingState(t.db, LANE))?.state !== 'onboarded', 'no step result and no onboarding was persisted by the stale worker');
    // a checkpoint whose run is not the lane's current run is discarded and the lane rerouted
    const out2 = await advanceLane(t.deps(), LANE);
    const run2 = (await getRun(t.db, 2))!;
    check(out2.action === 'stepped' && run2.id === 2 && run2.status === 'stopped' && run2.stopReason === 'rung_1_failed:2:strategy_reading_failed',
      'the next pass starts a fresh run from the router; a page the structured-data Strategy cannot read closes its proof deterministically');
    check((await getRun(t.db, 1))!.stopReason === 'run_revoked' && (await getRunningRun(t.db, LANE)) === null,
      'the stale checkpoint is never resumed: the revoked run stays revoked and no orphan run remains');
    await t.db.close();
  }

  console.log('\nDelete: destructive zero-knowledge reset, postings stay');
  {
    const t = await fresh('delete');
    await t.activeLane();
    const board = await t.recipe('b1');
    await claimLane(t.db, LANE, 'w1', NOW, 3600);
    const run = await beginDiscoveryRun(t.db, LANE, 777, NOW);
    const postings = await t.n('SELECT COUNT(*) AS n FROM postings');
    const retries = await t.n('SELECT COUNT(*) AS n FROM retrieval_retries');
    check(await deleteLane(t.db, LANE) === true, 'Delete reports it removed the lane');
    check((await getLane(t.db, LANE)) === null && await t.n('SELECT COUNT(*) AS n FROM lane_strategy_history WHERE lane = ?', [LANE]) === 0
      && await t.n('SELECT COUNT(*) AS n FROM lane_strategy_versions WHERE lane = ?', [LANE]) === 0 && await t.n('SELECT COUNT(*) AS n FROM lane_strategy_runtime WHERE lane = ?', [LANE]) === 0,
      'catalog, history, runtime and versions are erased');
    check(await t.n('SELECT COUNT(*) AS n FROM onboarding_lane_claims WHERE provider = ?', [LANE]) === 0 && await t.n('SELECT COUNT(*) AS n FROM lane_discovery_runs WHERE provider = ?', [LANE]) === 0
      && await t.n('SELECT COUNT(*) AS n FROM lane_discovery_run_steps') === 0 && await t.n('SELECT COUNT(*) AS n FROM board_evidence WHERE provider = ?', [LANE]) === 0,
      'claims, Discovery checkpoints (runs and steps) and the board evidence rows are erased');
    check(await t.n('SELECT COUNT(*) AS n FROM provider_recipes WHERE provider = ?', [LANE]) === 0 && board.id > 0, 'every recipe of the lane (lane-level and board-scoped) is erased');
    check(await t.n('SELECT COUNT(*) AS n FROM postings') === postings && await t.n('SELECT COUNT(*) AS n FROM retrieval_retries') === retries, 'postings and retries are untouched');
    const fin = await finishDiscoveryRun(t.db, LANE, run, NOW, 'proved');
    await setOnboardingState(t.db, { provider: LANE }, 'onboarded', { reason: 'late', proof: run });
    check(!fin.applied && (await getLane(t.db, LANE)) === null && await t.n('SELECT COUNT(*) AS n FROM board_evidence WHERE provider = ?', [LANE]) === 0,
      'a stale finisher after Delete affects zero rows: no lane, no board or trust record is recreated');
    check((await routeOf(t.db, LANE)) === 'discovery' && (await getLane(t.db, LANE))!.lifecycle === 'discovery' && (await listVersions(t.db, LANE)).length === 0
      && await t.n('SELECT COUNT(*) AS n FROM provider_recipes WHERE provider = ?', [LANE]) === 0, 'the next encounter starts from zero: Discovery, no version, no recipe');
    await t.db.close();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
