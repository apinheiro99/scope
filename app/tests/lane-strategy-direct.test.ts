// tests/lane-strategy-direct.test.ts — Taiga SCOPE Tasks #782/#893 (Story #780): a generic lane becomes Active only through an explicitly SUBMITTED
// Strategy its Discovery ladder executes and the strict proof verifies. A clean ladder alone proves nothing reusable; provenance mismatches fail closed;
// once proven, future postings route Execution with no new Discovery run. No draft/candidate/canary recipe row exists anywhere on this path.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { getOnboardingState, setOnboardingState } from './support/lane-state-fixture.ts';
import { getActiveRecipe } from '../src/provider-recipe-store.ts';
import { laneSpec, strategyEvidence } from './support/lane-recipe-fixture.ts';
import { ensureLane } from '../src/lane-strategy-catalog.ts';
import { submitLaneStrategy } from '../src/lane-strategy-submission.ts';
import { type RecipeSpec } from '../src/provider-recipe.ts';
import { getLane, listVersions, routeOf } from '../src/lane-strategy-catalog.ts';
import { eligibleLanes, getRun, getRunningRun, type OrchestratorDeps } from '../src/onboarding-orchestrator.ts';
import { listStrategyAttempts, nextLaneStrategy } from '../src/lane-strategy-catalog.ts';
import { revalidateLane } from '../src/lane-lifecycle.ts';
import { runOrchestratorPass } from '../src/onboarding-orchestrator-run.ts';
import { runRetryCycle } from '../src/retrieval-retry-worker.ts';
import type { LadderOutcome } from '../src/retrieval-ladder.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-lane-strategy-direct-'));
const LANE = 'gen.example.org';
const SPEC = (lane: string, variant = 'a') => laneSpec(lane, variant);
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const page = { structured: true, titles: ['x'], textLength: 400, descriptionLength: 400, text: 'A real description of the job.', description: 'A real description of the job. '.repeat(10), descriptionSource: 'json-ld', company: 'Acme' };

async function fresh(name: string, verdict: (url: string) => 'ok' | 'mismatch' | 'flaky' = () => 'ok') {
  const db = new DbDriver(join(dir, `${name}.db`));
  const retrieve = async (req: { posting: { url: string } }): Promise<LadderOutcome> => {
    const v = verdict(req.posting.url);
    const base = { accepted: false, stage: 'http', retrievalUrl: req.posting.url, attempts: [] } as const;
    if (v === 'mismatch') return { ...base, outcome: 'mismatch', reason: 'title_mismatch' } as LadderOutcome;
    if (v === 'flaky') return { ...base, outcome: 'unavailable', reason: 'request_failed' } as LadderOutcome;
    return ({ accepted: true, stage: 'http', retrievalUrl: req.posting.url, attempts: [], outcome: 'verified', reason: 'title_match', page, evidence: strategyEvidence(cur) } as unknown as LadderOutcome);
  };
  const executed: ({ fingerprint: string; spec: unknown } | undefined)[] = [];
  let cur: { fingerprint: string; spec: RecipeSpec } | undefined;
  const deps = (before?: () => Promise<void>): OrchestratorDeps => ({
    db, now: () => new Date(), log: () => undefined,
    execute: async ({ lanes, postingIds, strategy }) => {
      executed.push(strategy); cur = strategy;
      if (before) await before();
      await runRetryCycle({ db, providers: lanes, postingIds, now: () => new Date(Date.now() + 3_600_000), retrieve: retrieve as never, log: () => undefined });
    },
  });
  const add = async (n: number) => (await enrichPosting(db, { origin: 'ats', url: `https://${LANE}/${n}`, provider: 'x', company: 'Acme', title: `Role ${n}`, snapshot: snap })).postingId!;
  for (let i = 1; i <= 12; i++) await add(i);
  const submit = async (lane = LANE, variant = 'a') => { await ensureLane(db, lane, '2026-10-14T00:00:00.000Z'); const r = await submitLaneStrategy(db, lane, SPEC(lane, variant), 'test', '2026-10-14T00:00:00.000Z'); if (!r.ok) throw new Error(r.error); return r; };
  return { db, deps, add, submit, executed };
}

try {
  console.log('\nclean ladder, no candidate: nothing reusable was proved');
  {
    const t = await fresh('none');
    await runOrchestratorPass(t.deps());
    const run = (await getRun(t.db, 1))!;
    const lane = (await getLane(t.db, LANE))!;
    // A lane with no strategy is first offered the structured-data Strategy; this page has no JSON-LD, so it cannot read it.
    check(run.status === 'stopped' && run.stopReason === 'rung_1_failed:1:strategy_reading_failed', 'the clean run cannot read a page without structured data and stops');
    check((await getOnboardingState(t.db, LANE))?.state !== 'onboarded' && lane.lifecycle !== 'active', 'the lane is not onboarded and not Active');
    const attempts = await listStrategyAttempts(t.db, LANE);
    check(attempts.length === 1 && attempts[0].fingerprint === t.executed[0]?.fingerprint && attempts[0].runId === run.id, 'Task #893 real orchestrator path: the settled run records ONE failed Strategy attempt, the structured-data one');
    check((await eligibleLanes(t.db, new Date(Date.now() + 86_400_000 * 3).toISOString())).includes(LANE), 'strategy exhaustion does not park recoverable due work; the scheduler may open a fresh Discovery cycle');
    await runOrchestratorPass(t.deps());
    check((await getRun(t.db, 2))!.stopReason === 'no_reusable_strategy' && (await nextLaneStrategy(t.db, LANE)) === null, 'the next run has nothing reusable left, finishes stopped no_reusable_strategy and the lane is Unresolved');
    const runsBefore = Number((await t.db.query<{n:number}>('SELECT COUNT(*) AS n FROM lane_discovery_runs'))[0].n);
    await runOrchestratorPass(t.deps());
    const runsAfter = Number((await t.db.query<{n:number}>('SELECT COUNT(*) AS n FROM lane_discovery_runs'))[0].n);
    const autoCycles = Number((await t.db.query<{n:number}>("SELECT COUNT(*) AS n FROM lane_strategy_history WHERE lane=? AND event='lane_revalidated' AND reason='automatic_discovery_cycle'",[LANE]))[0].n);
    check(runsAfter === runsBefore + 1 && autoCycles === 1, 'one later pass opens exactly one fresh Discovery cycle; no same-pass busy loop');
    check((await listVersions(t.db, LANE)).length === 0 && (await routeOf(t.db, LANE)) === 'discovery', 'no strategy version is written and the lane still routes Discovery');
    await t.db.close();
  }

  console.log('\nTask #893: Revalidate in the middle of the run cannot record a failed attempt');
  {
    const t = await fresh('revoke');
    let done = false;
    await runOrchestratorPass(t.deps(async () => { if (!done) { done = true; await revalidateLane(t.db, LANE, { reason: 'mid_run' }); } }));
    const run = (await getRun(t.db, 1))!;
    check(run.status === 'stopped' && run.stopReason === 'run_revoked', 'the revoked run settles as run_revoked');
    check((await listStrategyAttempts(t.db, LANE)).length === 0, 'a late settlement of the revoked run records no failed attempt over the newer authority');
    await t.db.close();
  }

  console.log('\nclean ladder + submitted Strategy: the ladder executes exactly that spec and it becomes the active lane recipe');
  {
    const t = await fresh('cand');
    const sub = await t.submit();
    await runOrchestratorPass(t.deps());
    const run = (await getRun(t.db, 1))!;
    const active = (await getActiveRecipe(t.db, LANE))!;
    const versions = await listVersions(t.db, LANE);
    const lane = (await getLane(t.db, LANE))!;
    const expectedSpec = SPEC(LANE);
    check(t.executed.length > 0 && t.executed.every((s) => s?.fingerprint === sub.fingerprint && s.spec?.provider === expectedSpec.provider && s.spec?.schemaVersion === expectedSpec.schemaVersion && JSON.stringify(s.spec?.steps) === JSON.stringify(expectedSpec.steps)), 'every step handed the canonical executor the exact submitted spec (restart-safe: recovered from the Strategy history by fingerprint)');
    check(run.status === 'completed' && active.promotedBy === 'auto:discovery_ladder' && active.status === 'active', 'proved by the strict ladder proof and activated directly (no draft/canary row ever existed)');
    check((await t.db.query<{ n: number }>("SELECT COUNT(*) AS n FROM provider_recipes WHERE status IN ('draft','canary')"))[0].n === 0, 'no draft or canary recipe row was created for the lane Strategy');
    check(versions.length === 1 && versions[0].recipeId === active.id && versions[0].fingerprint === sub.fingerprint && versions[0].proofRunId === 1, 'one version records exactly that Strategy fingerprint and the proving run');
    check(lane.lifecycle === 'active' && lane.currentVersionId === versions[0].id && (await routeOf(t.db, LANE)) === 'execution', 'the lane is Active on that version and routes Execution');
    const runs = (await t.db.query<{ n: number }>('SELECT COUNT(*) AS n FROM lane_discovery_runs'))[0].n;
    await t.add(99);
    await runOrchestratorPass(t.deps());
    check((await routeOf(t.db, LANE)) === 'execution' && (await getRunningRun(t.db, LANE)) === null && (await t.db.query<{ n: number }>('SELECT COUNT(*) AS n FROM lane_discovery_runs'))[0].n === runs && (await listVersions(t.db, LANE)).length === 1,
      'a later posting uses the same lane recipe/version: no new Discovery run, no new version');
    await t.db.close();
  }

  console.log('\nthe generic guard verifies but the Strategy ITSELF fails its contract: never proved, never activated, recorded once, not retried');
  {
    const t = await fresh('stratfail');
    const sub = await t.submit(LANE, 'nomatchtoken'); // its extract never finds anything on the page
    await runOrchestratorPass(t.deps());
    const run = (await getRun(t.db, 1))!;
    const verifiedByGuard = (await t.db.query<{ n: number }>("SELECT COUNT(*) AS n FROM liveness_events WHERE code = 'retrieval_verified'"))[0].n;
    check(verifiedByGuard > 0, 'the identity/liveness guard did verify postings (guard truth untouched)');
    check(run.status === 'stopped' && (run.stopReason ?? '').includes('strategy_reading_failed'), 'the run ends stopped with strategy_reading_failed, not completed');
    check((await getLane(t.db, LANE))!.lifecycle !== 'active' && (await getActiveRecipe(t.db, LANE)) === null && (await listVersions(t.db, LANE)).length === 0 && (await getOnboardingState(t.db, LANE))?.state !== 'onboarded', 'no Active, no active recipe, no strategy version, not onboarded');
    const attempts = await listStrategyAttempts(t.db, LANE);
    check(attempts.length === 1 && attempts[0].fingerprint === sub.fingerprint, 'the failed Strategy attempt is recorded exactly once');
    const runs = (await t.db.query<{ n: number }>('SELECT COUNT(*) AS n FROM lane_discovery_runs'))[0].n;
    await runOrchestratorPass(t.deps());
    check((await nextLaneStrategy(t.db, LANE))?.fingerprint !== sub.fingerprint && (await listStrategyAttempts(t.db, LANE)).filter((a) => a.fingerprint === sub.fingerprint).length === 1 && (await t.db.query<{ n: number }>("SELECT COUNT(*) AS n FROM lane_discovery_runs WHERE strategy_fingerprint = ?", [sub.fingerprint]))[0].n === 1 && runs >= 1, 'that fingerprint is never attempted again in this cycle (one run, one failure row)');
    await t.db.close();
  }

  console.log('\nTask #902: a systemic rung_*_failed settlement retires the submitted Strategy ONCE; every finished run keeps the attempted fingerprint');
  {
    const t = await fresh('rungfail', () => 'mismatch'); // the Strategy runs but every posting fails the guard: systemic failure
    const sub = await t.submit();
    await runOrchestratorPass(t.deps());
    const run = (await getRun(t.db, 1))!;
    check(run.status === 'stopped' && /^rung_\d+_failed/.test(run.stopReason ?? ''), 'fixture: the run ends with a systemic rung_*_failed reason');
    const failed = await t.db.query<{ evidence: string; reason: string }>("SELECT evidence, reason FROM lane_strategy_history WHERE lane = ? AND event = 'strategy_attempt_failed'", [LANE]);
    const ev = failed.map((r) => JSON.parse(r.evidence));
    check(failed.length === 1 && ev[0].fingerprint === sub.fingerprint && ev[0].runId === 1 && /^rung_\d+_failed/.test(failed[0].reason), 'exactly one strategy_attempt_failed row with the attempted fingerprint and runId');
    const fin = (await t.db.query<{ evidence: string }>("SELECT evidence FROM lane_strategy_history WHERE lane = ? AND event = 'discovery_run_finished'", [LANE])).map((r) => JSON.parse(r.evidence));
    check(fin.length === 1 && fin[0].outcome === 'unproved' && fin[0].fingerprint === sub.fingerprint, 'discovery_run_finished keeps the attempted fingerprint while the outcome stays unproved');
    check((await nextLaneStrategy(t.db, LANE))?.fingerprint !== sub.fingerprint, 'the failed fingerprint is no longer selectable in this cycle');
    await runOrchestratorPass(t.deps());
    check((await t.db.query<{ n: number }>('SELECT COUNT(*) AS n FROM lane_discovery_runs WHERE strategy_fingerprint = ?', [sub.fingerprint]))[0].n === 1 && (await listStrategyAttempts(t.db, LANE)).filter((a) => a.fingerprint === sub.fingerprint).length === 1, 'a second pass does not run it again nor duplicate the failure (idempotent)');
    await t.db.close();
  }

  console.log('\nTask #902: a mid-run Revalidate still fences the rung failure');
  {
    const t = await fresh('rungrevoke', () => 'mismatch');
    await t.submit();
    let done = false;
    await runOrchestratorPass(t.deps(async () => { if (!done) { done = true; await revalidateLane(t.db, LANE, { reason: 'mid_run' }); } }));
    check((await listStrategyAttempts(t.db, LANE)).length === 0, 'the revoked run records no failed attempt over the newer authority');
    await t.db.close();
  }

  console.log('\nTask #902: cycle_exhausted_inconclusive stays non-failing but keeps the attempted fingerprint');
  {
    const t = await fresh('inconc', () => 'flaky');
    const sub = await t.submit();
    for (let i = 0; i < 6; i++) await runOrchestratorPass(t.deps());
    const run = (await getRun(t.db, 1))!;
    check(run.status === 'stopped' && run.stopReason === 'cycle_exhausted_inconclusive', 'fixture: the run exhausts its evidence cycle inconclusively');
    check((await listStrategyAttempts(t.db, LANE)).length === 0 && (await nextLaneStrategy(t.db, LANE))?.fingerprint === sub.fingerprint, 'no failure row is written and the Strategy stays selectable');
    const fin = (await t.db.query<{ evidence: string }>("SELECT evidence FROM lane_strategy_history WHERE lane = ? AND event = 'discovery_run_finished'", [LANE])).map((r) => JSON.parse(r.evidence));
    check(fin.length >= 1 && fin.every((e) => e.outcome === 'unproved' && e.fingerprint === sub.fingerprint), 'every finished row carries the attempted fingerprint with outcome unproved');
    check((await listVersions(t.db, LANE)).length === 0 && (await getLane(t.db, LANE))!.lifecycle !== 'active', 'an unproved row with a fingerprint activates and promotes nothing');
    await t.db.close();
  }

  console.log('\npreviously-trusted lane stays Revalidating while Discovery re-proves it');
  {
    const t = await fresh('reval');
    await setOnboardingState(t.db, { provider: LANE }, 'onboarded', { reason: 'legacy' }); // claims prior trust, no strategy -> Revalidating
    check((await getLane(t.db, LANE))!.lifecycle === 'revalidating', 'legacy onboarded without a strategy is repaired to Revalidating');
    await setOnboardingState(t.db, { provider: LANE }, 'in_review', { reason: 'recovery' }); // Recovery reopens Discovery for it
    await runOrchestratorPass(t.deps());
    const run = (await getRun(t.db, 1))!;
    check(run.status === 'stopped' && run.stopReason === 'rung_1_failed:1:strategy_reading_failed', 'the clean run with no candidate stops: the structured-data Strategy cannot read the page');
    check((await getLane(t.db, LANE))!.lifecycle === 'revalidating' && (await getOnboardingState(t.db, LANE))?.state !== 'onboarded' && (await listVersions(t.db, LANE)).length === 0,
      'final lifecycle is still Revalidating: not Discovery, not Active, not onboarded, no version');
    await t.db.close();
  }

  console.log('\nactivation failure after the proof was finalized fails closed');
  {
    const t = await fresh('actfail');
    await t.submit();
    // Deterministic fault: the store refuses to insert an active lane recipe, after the Catalog run was already finalized as proved.
    await t.db.exec("CREATE OR REPLACE FUNCTION scope_test_refuse_activation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.status = 'active' THEN RAISE EXCEPTION 'activation refused'; END IF; RETURN NEW; END $$");
    await t.db.exec("CREATE TRIGGER trg_test_refuse_activation BEFORE INSERT ON provider_recipes FOR EACH ROW EXECUTE FUNCTION scope_test_refuse_activation()");
    await runOrchestratorPass(t.deps());
    const run = (await getRun(t.db, 1))!;
    const finished = (await t.db.query<{ evidence: string }>("SELECT evidence FROM lane_strategy_history WHERE lane = ? AND event = 'discovery_run_finished'", [LANE])).map((r) => JSON.parse(r.evidence));
    check(finished.length === 1 && finished[0].outcome === 'proved', 'the proof was finalized before the activation was attempted');
    check(run.status === 'stopped' && (run.stopReason ?? '').startsWith('strategy_activation_failed'), 'the run ends stopped with strategy_activation_failed, never completed');
    check((await getLane(t.db, LANE))!.lifecycle !== 'active' && (await getOnboardingState(t.db, LANE))?.state !== 'onboarded' && (await routeOf(t.db, LANE)) === 'discovery', 'the lane is not Active, the provider is not onboarded, routing stays Discovery');
    check((await listVersions(t.db, LANE)).length === 0 && (await getActiveRecipe(t.db, LANE)) === null, 'no strategy version is installed and no recipe became active');
    await t.db.close();
  }

  console.log('\nprovenance mismatches fail closed');
  const tamper: [string, string][] = [
    ['the submitted Strategy left the history during the run', "DELETE FROM lane_strategy_history WHERE event = 'strategy_submitted'"],
    ['the run points at a different Strategy fingerprint', "UPDATE lane_discovery_runs SET strategy_fingerprint = 'deadbeef' WHERE id = 1"],
  ];
  for (const [what, sql] of tamper) {
    const t = await fresh(`tamper${what.length}`);
    await t.submit();
    let done = false;
    await runOrchestratorPass(t.deps(async () => { if (!done) { done = true; await t.db.query(sql); } }));
    const run = (await getRun(t.db, 1))!;
    check(run.status === 'stopped' && run.stopReason === 'strategy_mismatch' && (await listVersions(t.db, LANE)).length === 0 && (await getLane(t.db, LANE))!.lifecycle !== 'active' && (await getOnboardingState(t.db, LANE))?.state !== 'onboarded',
      `${what}: no Active, no onboarded, no version`);
    await t.db.close();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
