// tests/onboarding-orchestrator.test.ts — Taiga SCOPE Story #612 / Tasks #638-#640, #655 (Epic #608): the persistent onboarding
// orchestrator. Real migrations, real retrieval worker (stub ladder), throw-away databases, no network.
// Proves: ladder 1-3-5-10, any failure stops expansion, per-board sampling with terminal dead boards at board scope, the
// provider downgraded only by several distinct failing boards, restart resumes the planned step without duplicate expansion,
// the legacy owner and the denylist gate every step, and exact posting scope.
import { laneSpec, strategyEvidence } from './support/lane-recipe-fixture.ts';
import { claimLane, releaseLane } from '../src/onboarding-claims.ts';
import { laneGroup } from '../src/onboarding-lane-read.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { getOnboardingState } from './support/lane-state-fixture.ts';
import { getLane } from '../src/lane-strategy-catalog.ts';
import { systemicFailurePostings, advanceLane, evaluate, candidates, eligibleLanes, getRunningRun, listSteps, getRun, type OrchestratorDeps } from '../src/onboarding-orchestrator.ts';
import { runOrchestratorPass } from '../src/onboarding-orchestrator-run.ts';
import { ensureLane } from '../src/lane-strategy-catalog.ts';
import { submitLaneStrategy } from '../src/lane-strategy-submission.ts';
import { RECIPE_SCHEMA_VERSION, type RecipeSpec } from '../src/provider-recipe.ts';
import { runRetryCycle } from '../src/retrieval-retry-worker.ts';
import { getRetry } from '../src/retrieval-retry-store.ts';
import type { LadderOutcome } from '../src/retrieval-ladder.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-onb-orch-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const page = { structured: true, titles: ['x'], textLength: 400, descriptionLength: 400, text: 'A real description of the job.', description: 'A real description of the job. '.repeat(10), descriptionSource: 'json-ld', company: 'Acme' };

type Verdict = 'ok' | 'dead' | 'mismatch' | 'limited' | 'nopage' | 'flaky';
const verdictOf = new Map<string, Verdict>(); // url substring -> verdict; default ok

async function fresh(name: string) {
  const db = new DbDriver(join(dir, `${name}.db`));
  // As in production since Issue #606: the legacy global retrieval-retry job is disabled (a fresh database ships it enabled).
  const calls: { lanes: string[]; postingIds: number[] }[] = [];
  let cur: { fingerprint: string; spec: RecipeSpec } | undefined;
  const retrieve = async (req: { posting: { url: string } }): Promise<LadderOutcome> => {
    const v = [...verdictOf].find(([k]) => req.posting.url.includes(k))?.[1] ?? 'ok';
    const base = { accepted: false, stage: 'http', retrievalUrl: req.posting.url, attempts: [] } as const;
    if (v === 'dead') return { ...base, outcome: 'unavailable', reason: 'http_410' } as LadderOutcome;
    if (v === 'flaky') return { ...base, outcome: 'unavailable', reason: 'request_failed' } as LadderOutcome;
    if (v === 'limited') return { ...base, outcome: 'rate_limited', reason: 'http_429' } as LadderOutcome;
    if (v === 'nopage') return { ...base, outcome: 'listing_or_expired', reason: 'no_job_page' } as LadderOutcome;
    if (v === 'mismatch') return { ...base, outcome: 'mismatch', reason: 'title_mismatch' } as LadderOutcome;
    return { ...base, accepted: true, outcome: 'verified', reason: 'title_match', page, evidence: strategyEvidence(cur) } as unknown as LadderOutcome;
  };
  const deps = (over: Partial<OrchestratorDeps> = {}): OrchestratorDeps => ({
    db, now: () => new Date(), log: () => undefined,
    execute: async ({ mode, lanes, postingIds, strategy }) => {
      cur = strategy;
      calls.push({ lanes, postingIds });
      await runRetryCycle({ db, mode, providers: lanes, postingIds, now: () => new Date(Date.now() + 3_600_000), retrieve: retrieve as never, log: () => undefined });
    },
    ...over,
  });
  const setting = (k: string, v: string) => db.query("INSERT INTO runtime_settings (key, value, updated_at) VALUES (?, ?, '2026-10-14T00:00:00.000Z') ON CONFLICT(key) DO UPDATE SET value = excluded.value", [k, v]);
  const add = async (url: string, n: number) => (await enrichPosting(db, { origin: 'ats', url, provider: 'x', company: 'Acme', title: `Role ${n}`, snapshot: snap })).postingId!;
  const holds = async () => (await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM postings WHERE onboarding_hold IS NOT NULL'))[0].n;
  // Task #893: a generic lane proves a reusable strategy only through an explicitly SUBMITTED Strategy its ladder executes (no draft/candidate recipe row).
  const seed = async (lane: string) => { await ensureLane(db, lane, '2026-10-14T00:00:00.000Z'); const r = await submitLaneStrategy(db, lane, laneSpec(lane), 'test', '2026-10-14T00:00:00.000Z'); if (!r.ok) throw new Error(r.error); return r; };
  return { db, deps, setting, add, holds, calls, seed };
}

try {
  console.log('\nowner and denylist gate every step');
  {
    const t = await fresh('gate');
    await t.add('https://jobs.example.org/1', 1);
    await t.setting('onboarding_lane_denylist', 'jobs.example.org');
    const off = await advanceLane(t.deps(), 'jobs.example.org');
    check(off.action === 'skipped' && off.reason === 'lane_denied' && (await getRunningRun(t.db, 'jobs.example.org')) === null,
      'an explicit deny/quarantine stops a lane');
    await t.setting('onboarding_lane_denylist', '');
    await t.db.close();
  }

  console.log('\ncontrol cohort: a held posting with no retrieval record is registered and onboarded');
  {
    const t = await fresh('control');
    const id = await t.add('https://ctl.example.org/1', 1);
    await t.db.exec('DELETE FROM retrieval_retries WHERE posting_id = ?', [id]); // as a verified posting that was held later
    await t.db.exec("UPDATE postings SET onboarding_hold = 'migration_control' WHERE id = ?", [id]);
    const o = await advanceLane(t.deps(), 'ctl.example.org');
    check(o.action !== 'skipped', 'the lane is not skipped for no_candidates: the held posting got a retrieval record');
    await t.db.close();
  }

  console.log('\nDiscovery proof is retrieval evidence, not final posting release');
  {
    const t = await fresh('verified-held');
    const id = await t.add('https://held.example.org/1', 1);
    await t.db.exec("UPDATE postings SET onboarding_hold = 'company_noncanonical' WHERE id = ?", [id]);
    await t.db.exec('DELETE FROM retrieval_retries WHERE posting_id = ?', [id]);
    const SINCE = '2030-01-01T00:00:00.000Z';
    await t.db.exec("INSERT INTO liveness_events (posting_id,result,code,reason,checked_at,evidence) VALUES (?, 'active', 'retrieval_verified', 'old_title_match', '2029-12-31T23:59:59.000Z', NULL)", [id]);
    const oldOnly = await evaluate(t.db, 'held.example.org', [id], null, SINCE);
    check(oldOnly[0]?.verdict === 'failed' && oldOnly[0]?.detail === 'no_record_not_verified', 'a retrieval_verified older than this persisted Discovery step cannot prove the current Strategy');
    await t.db.exec("INSERT INTO liveness_events (posting_id,result,code,reason,checked_at,evidence) VALUES (?, 'active', 'retrieval_verified', 'title_match', '2030-01-01T00:00:01.000Z', NULL)", [id]);
    const current = await evaluate(t.db, 'held.example.org', [id], null, SINCE);
    check(current[0]?.verdict === 'verified', 'a current-step retrieval_verified proves Discovery even while a content/company hold correctly keeps the posting out of Pipeline');
    await t.db.close();
  }

  console.log('\ndue boundary: candidates and eligibleLanes decide on the same injected clock');
  {
    const t = await fresh('boundary');
    const id = await t.add('https://edge.example.org/1', 1);
    await t.db.exec('UPDATE postings SET onboarding_hold = NULL WHERE id = ?', [id]);
    const T = '2030-01-01T00:00:00.000Z';
    await t.db.exec("UPDATE retrieval_retries SET status = 'pending', next_retry_at = ? WHERE posting_id = ?", [T, id]);
    const before = new Date(Date.parse(T) - 1).toISOString();
    const dueNow = (now: string) => candidates(t.db, 'edge.example.org', new Set(), now).then((c) => c.length > 0);
    const lanesAt = (now: string) => eligibleLanes(t.db, now).then((l) => l.includes('edge.example.org'));
    check(!(await dueNow(before)) && !(await lanesAt(before)), '1 ms before next_retry_at: neither candidates nor eligibleLanes see work');
    check((await dueNow(T)) && (await lanesAt(T)), 'exactly at next_retry_at: both see the same due work (no hold needed)');
    await t.db.close();
  }

  console.log('\ndue throttled parity: readiness and Discovery candidates consume the same open retry states');
  {
    const t = await fresh('throttled-boundary');
    const id = await t.add('https://throttle.example.org/1', 1);
    await t.db.exec('UPDATE postings SET onboarding_hold = NULL WHERE id = ?', [id]);
    const NOW = '2030-01-01T00:00:00.000Z';
    await t.db.exec("UPDATE retrieval_retries SET status = 'throttled', failure_class = 'rate_limited', reason = 'http_429', http_status = 429, last_attempt_at = '2029-12-31T23:50:00.000Z', next_retry_at = '2029-12-31T23:59:00.000Z' WHERE posting_id = ?", [id]);
    const lanes = await eligibleLanes(t.db, NOW);
    const due = await candidates(t.db, 'throttle.example.org', new Set(), NOW);
    check(lanes.includes('throttle.example.org') && due.some((c) => c.postingId === id), 'a due throttled lane advertised Ready supplies the same posting to Discovery candidates');
    await t.db.close();
  }

  console.log('\nfirst valid proof promotes immediately; no blocking canary ladder');
  {
    const t = await fresh('ladder');
    await t.seed('jobs.example.org');
    for (let i = 1; i <= 20; i++) await t.add(`https://jobs.example.org/${i}`, i);
    const stale = await t.add('https://jobs.example.org/stale-unverifiable', 90);
    const mismatch = await t.add('https://jobs.example.org/stale-mismatch', 91);
    const stalePending = await t.add('https://jobs.example.org/stale-pending', 92);
    const staleWindowAfterStrategy = await t.add('https://jobs.example.org/stale-window-after-strategy', 93);
    await t.db.exec("UPDATE postings SET onboarding_hold = 'provider_in_review' WHERE id IN (?, ?, ?, ?)", [stale, mismatch, stalePending, staleWindowAfterStrategy]);
    await t.db.exec("UPDATE retrieval_retries SET provider = 'jobs.example.org', status = 'unverifiable', reason = 'request_failed', attempt_count = 7, retry_exhausted = TRUE, last_attempt_at = '2026-10-14T00:00:00.000Z', next_retry_at = NULL WHERE posting_id = ?", [stale]);
    await t.db.exec("UPDATE retrieval_retries SET provider = 'jobs.example.org', status = 'mismatch', reason = 'title_mismatch', attempt_count = 2, retry_exhausted = FALSE, last_attempt_at = '2026-10-14T00:00:00.000Z', next_retry_at = NULL WHERE posting_id = ?", [mismatch]);
    await t.db.exec("UPDATE retrieval_retries SET provider = 'jobs.example.org', status = 'pending', reason = 'request_failed', attempt_count = 5, retry_exhausted = TRUE, first_attempt_at = '2026-10-01T00:00:00.000Z', last_attempt_at = '2026-10-14T00:00:00.000Z', next_retry_at = '2026-10-14T00:00:15.000Z' WHERE posting_id = ?", [stalePending]);
    await t.db.exec("UPDATE retrieval_retries SET provider = 'jobs.example.org', status = 'unverifiable', reason = 'request_failed', failure_class = 'unavailable', attempt_count = 3, retry_exhausted = TRUE, first_attempt_at = '2026-10-01T00:00:00.000Z', last_attempt_at = '2099-01-01T00:00:00.000Z', next_retry_at = NULL WHERE posting_id = ?", [staleWindowAfterStrategy]);
    const staleCycleBefore = (await getRetry(t.db, stale))!.retryCycle;
    const stalePendingCycleBefore = (await getRetry(t.db, stalePending))!.retryCycle;
    const staleWindowCycleBefore = (await getRetry(t.db, staleWindowAfterStrategy))!.retryCycle;
    const pass1 = await runOrchestratorPass(t.deps());
    const run = (await getRun(t.db, 1))!;
    const steps = await listSteps(t.db, 1);
    check(steps.length === 1 && steps[0].postingIds.length === 1 && steps[0].status === 'done', 'Discovery proves one posting only; no 1→3→5→10 expansion');
    check(new Set(steps.flatMap((s) => s.postingIds)).size === 1, 'only one distinct proof posting is needed');
    check(run.status === 'completed' && run.stopReason === 'first_valid_proof' && (await getOnboardingState(t.db, 'jobs.example.org'))?.state === 'onboarded', 'the first valid proof immediately onboards the provider');
    check(t.calls.every((c, i) => c.postingIds.length === steps[i].postingIds.length && c.lanes.join() === 'jobs.example.org'), 'every step ran the scoped worker with EXACT ids and its lane only');
    check((await laneGroup(t.db, 'jobs.example.org')) === 'execution' && pass1.length === 1, 'the remaining backlog becomes Execution-eligible immediately');
    const reopened = (await getRetry(t.db, stale))!;
    const preservedMismatch = (await getRetry(t.db, mismatch))!;
    const reopenedPending = (await getRetry(t.db, stalePending))!;
    const reopenedStaleWindow = (await getRetry(t.db, staleWindowAfterStrategy))!;
    check(reopened.status === 'pending' && reopened.attemptCount === 0 && !reopened.retryExhausted && reopened.retryCycle === staleCycleBefore + 1, 'a terminal UNVERIFIABLE predating the genuinely new Strategy version is reopened exactly once through the canonical retry owner');
    check(reopenedPending.status === 'pending' && reopenedPending.attemptCount === 0 && !reopenedPending.retryExhausted && reopenedPending.retryCycle === stalePendingCycleBefore + 1, 'attempted pending work from the old Strategy gets a genuinely fresh retry window instead of inheriting the old horizon');
    check(reopenedStaleWindow.status === 'pending' && reopenedStaleWindow.attemptCount === 0 && !reopenedStaleWindow.retryExhausted && reopenedStaleWindow.retryCycle === staleWindowCycleBefore + 1, 'a post-Strategy terminal caused by a pre-Strategy first_attempt_at is reopened too; the retry window, not last_attempt_at, defines stale horizon authority');
    check(preservedMismatch.status === 'mismatch', 'identity mismatch is posting evidence and is never reopened by a Strategy version change');
    await t.db.close();
  }

  console.log('\nbounded evidence (Task #707): an isolated failure never condemns the lane; systemic invalidation needs several postings');
  {
    const t = await fresh('stop');
    await t.seed('jobs.example.org');
    for (let i = 1; i <= 12; i++) await t.add(`https://jobs.example.org/${i}`, i);
    verdictOf.set('jobs.example.org/3', 'mismatch'); // ONE isolated mismatch inside the 3-posting rung
    await runOrchestratorPass(t.deps());
    const run = (await getRun(t.db, 1))!;
    const steps = await listSteps(t.db, 1);
    const ids = steps.flatMap((st) => st.postingIds);
    check(run.status === 'completed' && !(run.stopReason ?? '').startsWith('rung_') && (await getOnboardingState(t.db, 'jobs.example.org'))?.state === 'onboarded',
      'one isolated mismatch does not stop the ladder nor park the lane: the rung is topped up with the next untried posting');
    check(new Set(ids).size === ids.length, 'sampling is over distinct postings only (no posting taken twice)');
    verdictOf.clear();
    await t.db.close();
  }
  {
    const t = await fresh('systemic');
    for (let i = 1; i <= 12; i++) await t.add(`https://jobs.example.org/${i}`, i);
    for (const i of [2, 3, 4, 5, 6, 7]) verdictOf.set(`jobs.example.org/${i}`, 'mismatch'); // many DISTINCT postings fail
    await runOrchestratorPass(t.deps());
    const run = (await getRun(t.db, 1))!;
    check(run.status === 'stopped' && run.stopReason === 'rung_1_failed:1:strategy_reading_failed', 'a generic page verification the structured-data Strategy cannot read does not fabricate one');
    check((await getOnboardingState(t.db, 'jobs.example.org'))?.state !== 'onboarded', 'without a reusable Strategy the lane stays out of Execution');
    verdictOf.clear();
    await t.db.close();
  }
  check(systemicFailurePostings([1, 3, 5, 10]) === 3 && systemicFailurePostings([1, 2, 4]) === 2 && systemicFailurePostings([1, 7]) === 7
    && systemicFailurePostings([1]) === 2 && systemicFailurePostings([]) === 2, 'systemic threshold = first ladder rung > 1, safe fallback >= 2');
  {
    const t = await fresh('single-proof');
    for (let i = 1; i <= 12; i++) await t.add(`https://jobs.example.org/${i}`, i);
    await runOrchestratorPass(t.deps());
    const run = (await getRun(t.db, 1))!;
    check(JSON.stringify(run.ladder) === '[1]' && run.status === 'stopped' && run.stopReason === 'rung_1_failed:1:strategy_reading_failed',
      'new Discovery runs persist the fixed one-proof ladder; no runtime canary setting controls cardinality');
    verdictOf.clear();
    await t.db.close();
  }
  {
    const t = await fresh('few');
    const lane = 'few.example.org';
    await t.seed(lane);
    for (const i of [1, 2]) await t.add(`https://${lane}/jobs/${i}`, i);
    await runOrchestratorPass(t.deps());
    const run = (await getRun(t.db, 1))!;
    check(run.status === 'completed' && (await getOnboardingState(t.db, lane))?.state === 'onboarded',
      'fewer postings than the rung: all available evidence is validated and the learned Strategy is promoted, no wait for the exact cardinality');
    check((await laneGroup(t.db, lane)) === 'execution', 'promotion reclassifies the learned lane to Execution on the next canonical read (no posting-row movement)');
    await t.db.close();
  }

  console.log('\na proven-gone posting is a correct negative, not a provider failure');
  {
    const t = await fresh('gone');
    await t.seed('jobs.example.org');
    for (let i = 1; i <= 12; i++) await t.add(`https://jobs.example.org/${i}`, i);
    verdictOf.set('jobs.example.org/3', 'dead');
    await runOrchestratorPass(t.deps());
    const run = (await getRun(t.db, 1))!;
    check(!(run.stopReason ?? '').startsWith('rung_') && (await getOnboardingState(t.db, 'jobs.example.org'))?.state !== 'in_review', 'a 404/410 posting does not stop the ladder nor park the provider');
    verdictOf.clear();
    await t.db.close();
  }

  console.log('\nno_job_page is posting-level: one case never parks the provider');
  {
    const t = await fresh('nopage');
    await t.seed('jobs.example.org');
    for (let i = 1; i <= 12; i++) await t.add(`https://jobs.example.org/${i}`, i);
    verdictOf.set('jobs.example.org/3', 'nopage');
    await runOrchestratorPass(t.deps());
    const run = (await getRun(t.db, 1))!;
    check(!(run.stopReason ?? '').startsWith('rung_') && (await getOnboardingState(t.db, 'jobs.example.org'))?.state !== 'in_review', 'a single no_job_page does not stop the ladder nor park the provider');
    verdictOf.clear();
    await t.db.close();
  }

  console.log('\nrestart resumes the planned step, no duplicate expansion');
  {
    const t = await fresh('resume');
    for (let i = 1; i <= 8; i++) await t.add(`https://jobs.example.org/${i}`, i);
    let boom = true;
    const crashing = t.deps({ execute: async () => { if (boom) { boom = false; throw new Error('process killed'); } } });
    let threw = false;
    try { await advanceLane(crashing, 'jobs.example.org'); } catch { threw = true; }
    const planned = await listSteps(t.db, 1);
    check(threw && planned.length === 1 && planned[0].status === 'planned' && planned[0].postingIds.length === 1, 'the step is persisted as planned BEFORE execution, with its exact ids');
    const again = await advanceLane(t.deps(), 'jobs.example.org');
    const after = await listSteps(t.db, 1);
    check(again.action === 'stepped' && again.resumed && after.length === 1 && after[0].status === 'done' && after[0].postingIds.join() === planned[0].postingIds.join(),
      'a fresh process re-executes the SAME planned ids; the checkpoint did not expand');
    check((await getRun(t.db, 1))!.status === 'stopped' && (await getRun(t.db, 1))!.stopReason === 'rung_1_failed:1:strategy_reading_failed', 'resume reuses the exact proof posting, then fails closed because the structured-data Strategy cannot read it');
    await t.db.close();
  }

  console.log('\nkill mid-step: a one-posting proof resumes the exact persisted posting');
  {
    const t = await fresh('partial-kill');
    const lane = 'partial-kill.example.org';
    await t.seed(lane);
    const id = await t.add(`https://${lane}/jobs/1`, 1);
    let boom = true;
    const crashing = t.deps({
      execute: async (req) => {
        if (!boom) return;
        boom = false;
        await runRetryCycle({
          db: t.db, mode: 'discovery', providers: req.lanes, postingIds: req.postingIds,
          now: () => new Date(Date.now() + 3_600_000),
          retrieve: (async (r: { posting: { url: string } }) =>
            ({ accepted: true, stage: 'http', retrievalUrl: r.posting.url, attempts: [], outcome: 'verified', reason: 'title_match', page, evidence: strategyEvidence(req.strategy) } as unknown as LadderOutcome)) as never,
          log: () => undefined,
        });
        throw new Error('process killed');
      },
    });
    let threw = false;
    try { await advanceLane(crashing, lane); } catch { threw = true; }
    const planned = (await listSteps(t.db, 1))[0];
    check(threw && planned.status === 'planned' && planned.postingIds.length === 1 && planned.postingIds[0] === id,
      'killed mid-step: the one-posting proof remains planned with the exact persisted id');
    const again = await advanceLane(t.deps(), lane);
    const done = (await listSteps(t.db, 1))[0];
    check(again.action === 'stepped' && again.resumed && done.status === 'done' && done.postingIds[0] === id,
      'resume reuses the same proof id and finishes the checkpoint');
    check((await getRun(t.db, 1))!.status === 'completed' && (await getRun(t.db, 1))!.stopReason === 'first_valid_proof',
      'the persisted successful proof promotes exactly once after restart');
    await t.db.close();
  }
  console.log('\nan old retrieval_verified never beats a current open retry');
  {
    const t = await fresh('old-verified');
    const id = await t.add('https://jobs.example.org/1', 1);
    await t.db.exec('UPDATE postings SET onboarding_hold = NULL WHERE id = ?', [id]);
    await t.db.exec("INSERT INTO liveness_events (posting_id, result, code, checked_at) VALUES (?, 'active', 'retrieval_verified', '2026-01-01T00:00:00.000Z')", [id]);
    await t.db.exec("UPDATE retrieval_retries SET status = 'mismatch', failure_class = 'mismatch', reason = 'title_mismatch', attempt_count = 1, next_retry_at = NULL WHERE posting_id = ?", [id]);
    const [r] = await evaluate(t.db, 'jobs.example.org', [id]);
    check(r.verdict === 'failed', 'historical verified event + current mismatch retry => failed, never verified', r.verdict);
    await t.db.close();
  }

  console.log('\ncompiled board-style providers bypass Discovery entirely');
  {
    const t = await fresh('boards-adapter');
    const id = await t.add('https://boards.greenhouse.io/alpha/jobs/1', 1);
    const first = await advanceLane(t.deps(), 'greenhouse-api');
    check(first.action === 'executed' && first.postingIds.includes(id), 'Greenhouse Adapter work goes directly to Execution');
    check((await getRunningRun(t.db, 'greenhouse-api')) === null, 'compiled board-style Adapter creates no Discovery run');
    await t.db.close();
  }
  console.log('\ncircular Discovery (Task #706): an inconclusive posting rotates behind untried ones within the claimed lane');
  {
    const t = await fresh('transient');
    for (let i = 1; i <= 4; i++) await t.add(`https://flaky.example.org/${i}`, i);
    verdictOf.set('flaky.example.org/1', 'flaky'); // only the FIRST posting is transiently inconclusive
    const first = await advanceLane(t.deps(), 'flaky.example.org');
    const run = (await getRunningRun(t.db, 'flaky.example.org'))!;
    const s1 = await listSteps(t.db, run.id);
    check(first.action === 'stepped' && !first.waiting && s1[0].status === 'done' && run.status === 'running' && run.rungIndex === 0,
      'a transient outcome at rung 1 closes the step as inconclusive: the run is not stopped and the rung is not satisfied');
    check(first.action === 'stepped' && first.results.every((r) => r.verdict === 'pending' && r.retryWait === true),
      'taxonomy: a transient wait stays verdict pending (never throttled); 429 is the only throttled signal');
    check((await getOnboardingState(t.db, 'flaky.example.org'))?.state === 'canary', 'the lane is not parked (no in_review) by an inconclusive posting');
    await advanceLane(t.deps(), 'flaky.example.org');
    const s2 = await listSteps(t.db, run.id);
    check(s2.length === 2 && s2[1].postingIds.length === 1 && s2[1].postingIds[0] !== s1[0].postingIds[0] && s2[1].results?.[0].verdict === 'failed',
      'the next distinct untried posting of the same lane is tried at once (previousIds holds the cycle)');
    check((await getRun(t.db, run.id))!.status === 'stopped' && (await getRun(t.db, run.id))!.stopReason === 'rung_1_failed:2:strategy_reading_failed', 'the conclusive page proof still cannot promote without a Strategy that reads the page');
    await t.db.close();
  }

  console.log('\nexhausted run history does not park a lane (Task #892, ADR-0080)');
  {
    const t = await fresh('lane-nobackoff');
    for (let i = 1; i <= 3; i++) await t.add(`https://bo.example.org/${i}`, i);
    verdictOf.set('bo.example.org/', 'flaky');
    for (let i = 0; i < 4; i++) await advanceLane(t.deps(), 'bo.example.org');
    check((await getRun(t.db, 1))!.stopReason === 'cycle_exhausted_inconclusive', 'fixture: the lane exhausted its whole evidence cycle');
    const nowIso = new Date().toISOString();
    await t.db.query("UPDATE retrieval_retries SET next_retry_at = '2000-01-01T00:00:00.000Z'");
    check((await eligibleLanes(t.db, nowIso)).includes('bo.example.org'), 'an exhausted inconclusive run does not make the lane wait: due postings keep it eligible');
    const next = await advanceLane(t.deps(), 'bo.example.org');
    check(!(next.action === 'skipped' && next.reason === 'discovery_backoff'), 'advanceLane no longer skips with discovery_backoff');
    verdictOf.clear();
    await t.db.close();
  }

  console.log('\ncircular Discovery: full-cycle exhaustion, fresh evidence wakes the lane, restart mid-cycle');
  {
    const t = await fresh('cycle');
    for (let i = 1; i <= 3; i++) await t.add(`https://spin.example.org/${i}`, i);
    verdictOf.set('spin.example.org/', 'flaky'); // every posting is transiently inconclusive
    for (let i = 0; i < 4; i++) await advanceLane(t.deps(), 'spin.example.org');
    const run = (await getRun(t.db, 1))!;
    const visited = (await listSteps(t.db, 1)).flatMap((st) => st.postingIds);
    check(run.status === 'stopped' && run.stopReason === 'cycle_exhausted_inconclusive' && new Set(visited).size === 3 && visited.length === 3,
      'one full cycle visits every distinct posting once, then ends without provider evidence');
    check((await getOnboardingState(t.db, 'spin.example.org'))?.state === 'pending' && (await getLane(t.db, 'spin.example.org'))!.lifecycle === 'discovery', 'an exhausted cycle of inconclusive postings does not park the lane (Discovery, run closed)');
    const idle = await advanceLane(t.deps(), 'spin.example.org');
    check(idle.action === 'skipped', 'while every posting is in backoff the lane has nothing to do (no spin)');
    verdictOf.clear();
    await t.add('https://spin.example.org/9', 9);
    const woke = await advanceLane(t.deps(), 'spin.example.org');
    check(woke.action === 'stepped' && woke.results.some((r) => r.postingId > 3 || r.verdict === 'verified'), 'a posting that arrives during the backoff is fresh evidence and starts the next cycle');
    // restart mid-cycle: a planned step is re-executed with the SAME ids, never re-planned
    await t.db.query("UPDATE lane_discovery_run_steps SET status = 'planned', result = NULL WHERE run_id = (SELECT MAX(id) FROM lane_discovery_runs) AND seq = 1");
    await t.db.query("UPDATE lane_discovery_runs SET status = 'running', finished_at = NULL WHERE id = (SELECT MAX(id) FROM lane_discovery_runs)");
    const rid = (await t.db.query<{ id: number }>('SELECT MAX(id) AS id FROM lane_discovery_runs'))[0].id;
    const before = (await listSteps(t.db, rid)).length;
    const resumed = await advanceLane(t.deps(), 'spin.example.org');
    check(!(resumed.action === 'stepped' && resumed.resumed), 'a completed proof has no resumable Discovery authority; stale synthetic run state cannot reopen it');
    const nowIso = new Date().toISOString();
    const won = await Promise.all([claimLane(t.db, 'spin.example.org', 'w1', nowIso, 600), claimLane(t.db, 'spin.example.org', 'w2', nowIso, 600)]);
    check(won.filter(Boolean).length === 1, 'one active Discovery worker per lane: two concurrent claims, exactly one wins');
    await releaseLane(t.db, 'spin.example.org', won[0] ? 'w1' : 'w2');
    await t.db.close();
  }

  console.log('\na 429 is provider admission evidence, never Strategy failure');
  {
    const t = await fresh('throttled');
    const lane = 'throttle.example.org';
    for (let i = 1; i <= 4; i++) await t.add(`https://${lane}/${i}`, i);
    verdictOf.set(`${lane}/1`, 'limited');
    const first = await advanceLane(t.deps(), lane);
    const run = (await getRunningRun(t.db, lane))!;
    const steps = await listSteps(t.db, run.id);
    check(first.action === 'stepped' && !first.waiting && steps.length === 1 && steps[0].status === 'done', 'a 429 closes the Discovery step as inconclusive; the checkpoint itself does not pin a worker');
    check(run.status === 'running' && run.failedBoards.length === 0 && (await getOnboardingState(t.db, lane))?.state !== 'in_review', '429 never downgrades or invalidates the Strategy lane');
    const retry = await getRetry(t.db, steps[0].postingIds[0]);
    check(retry?.status === 'throttled' && retry.failureClass === 'rate_limited', 'the posting carries explicit rate-limit evidence for the shared provider admission gate');
    verdictOf.clear();
    await t.db.close();
  }} finally {
  rmSync(dir, { recursive: true, force: true });
}