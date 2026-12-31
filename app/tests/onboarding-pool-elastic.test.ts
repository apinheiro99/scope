// Specialized onboarding pools (ADR-0093): independent class maxima, no global allocator/reservations.
// Eligibility/routing remain canonical and a class with no work consumes zero claims.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { activateLaneRecipe, laneSpec } from './support/lane-recipe-fixture.ts';
import { setOnboardingState } from './support/lane-state-fixture.ts';
import { eligibleLanes } from '../src/onboarding-orchestrator.ts';
import { runPoolPass } from '../src/onboarding-pool.ts';
import { releaseOrphanClaims, claimLane, listClaims } from '../src/onboarding-claims.ts';
import { getPoolView } from '../src/onboarding-pool-view.ts';
import { laneGroup } from '../src/onboarding-lane-read.ts';
import { readOnboardingWorkerMaxima, setOnboardingWorkerMaxima, DEFAULT_WORKER_MAX } from '../src/onboarding-worker-policy.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-specialized-pools-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const T0 = '2026-10-14T12:00:00.000Z';
try {
  const db = new DbDriver(join(dir, 'main.db'));
  const post = async (host: string, n: number, attempts = 0) => {
    const id = (await enrichPosting(db, { origin: 'ats', url: `https://${host}/job/${n}`, provider: 'x', company: 'Acme', title: `Role ${n}`, snapshot: snap })).postingId!;
    await db.query("UPDATE retrieval_retries SET next_retry_at='2026-10-14T00:00:00.000Z', provider=?, attempt_count=? WHERE posting_id=?", [host, attempts, id]);
    return id;
  };

  console.log('\ncanonical class maxima');
  check(JSON.stringify(await readOnboardingWorkerMaxima(db)) === JSON.stringify(DEFAULT_WORKER_MAX), 'missing settings use the one canonical class defaults');
  check((await setOnboardingWorkerMaxima(db, { execution: 0 }, T0)).kind === 'invalid', 'class maximum below 1 is rejected');
  check((await setOnboardingWorkerMaxima(db, { heavy: 11 }, T0)).kind === 'invalid', 'class maximum above 10 is rejected');
  await setOnboardingWorkerMaxima(db, { execution: 4, discovery: 2, heavy: 3, retry: 1 }, T0);
  check(JSON.stringify(await readOnboardingWorkerMaxima(db)) === JSON.stringify({ execution: 4, discovery: 2, heavy: 3, retry: 1 }), 'each class maximum is independently configurable');

  console.log('\neligibility/routing remain canonical');
  const executionId = await post('boards.greenhouse.io', 1, 0);
  await setOnboardingState(db, { provider: 'greenhouse-api' }, 'onboarded', { reason: 'test' });
  const discoveryId = await post('newlane.example.org', 2, 0);
  await post('denied.example.org', 3, 0);
  await db.query("INSERT INTO runtime_settings(key,value,updated_at) VALUES('onboarding_lane_denylist','denied.example.org',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [T0]);
  const lanes = await eligibleLanes(db, T0);
  check(lanes.includes('greenhouse-api') && lanes.includes('newlane.example.org'), 'due Execution and Discovery lanes are eligible without an allowlist');
  check(!lanes.includes('denied.example.org'), 'denylist remains authoritative');

  console.log('\nclass isolation and independent concurrency');
  let execLive = 0, execPeak = 0, discLive = 0, discPeak = 0;
  const executed = new Set<number>();
  const deps = { db, now: () => new Date(T0), log: () => undefined, execute: async (r: { runId: number; postingIds: number[] }) => {
    if (r.runId > 0) { discLive++; discPeak = Math.max(discPeak, discLive); await new Promise((ok) => setTimeout(ok, 25)); discLive--; return; }
    execLive++; execPeak = Math.max(execPeak, execLive); r.postingIds.forEach((id) => executed.add(id)); await new Promise((ok) => setTimeout(ok, 25));
    await db.query(`DELETE FROM retrieval_retries WHERE posting_id IN (${r.postingIds.map(() => '?').join(',')})`, r.postingIds); execLive--;
  } } as never;
  const pass = await runPoolPass(deps, { workerPrefix: 'sp' });
  check(executed.has(executionId), 'known strategy posting executes through Execution');
  check(pass.lanes.some((l) => l.lane === 'newlane.example.org'), 'unknown lane is independently dispatched through Discovery');
  check(execPeak <= 4 && discPeak <= 2, 'each class respects only its own configured maximum');
  const view = await getPoolView(db, T0);
  check(view.maxima.execution === 4 && view.maxima.discovery === 2 && view.maxima.heavy === 3 && view.maxima.retry === 1, 'public pool view exposes the same canonical maxima');
  check(!('size' in view) && !('groups' in view) && !('backlog' in view), 'public view has no retired global-pool allocation/backlog model');

  console.log('\ncohort promotion stays metadata-only');
  const host = 'cohort.example.org';
  for (let n = 1; n <= 5; n++) await post(host, 20 + n, 0);
  const before = JSON.stringify(await db.query('SELECT id,queue_state,onboarding_hold,updated_at FROM postings WHERE id IN (SELECT posting_id FROM retrieval_retries WHERE provider=?) ORDER BY id', [host]));
  check((await laneGroup(db, host, T0)) === 'discovery', 'unproven cohort is Discovery');
  await activateLaneRecipe(db, laneSpec(host), T0);
  check((await laneGroup(db, host, T0)) === 'execution', 'one active lane strategy promotes the cohort to Execution');
  const after = JSON.stringify(await db.query('SELECT id,queue_state,onboarding_hold,updated_at FROM postings WHERE id IN (SELECT posting_id FROM retrieval_retries WHERE provider=?) ORDER BY id', [host]));
  check(before === after, 'promotion changes catalog routing, not posting rows');

  console.log('\norphan claim cleanup is class-agnostic and does not invent global capacity');
  await claimLane(db, 'orphan.example.org', 'old-discovery-w1', T0, 3600);
  await claimLane(db, `posting:${discoveryId}`, 'old-execution-w1', T0, 3600);
  const released = await releaseOrphanClaims(db, 'current');
  check(released.length === 2, 'startup releases every prior-owner claim regardless of class');
  check((await listClaims(db, T0)).length === 0, 'no orphan claim remains');

  await db.close();
} finally { rmSync(dir, { recursive: true, force: true }); }
