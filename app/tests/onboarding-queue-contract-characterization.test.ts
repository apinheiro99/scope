// tests/onboarding-queue-contract-characterization.test.ts — Taiga SCOPE Task #703 (Story #700, Epic #679).
// Locked the evidence BEFORE any runtime change (Task #703), then flipped as each target was delivered:
//   #704 posting-level leases (lease columns)           -> check
//   #705 global FIFO, transient Intake, no blanket 24h  -> check (this file now asserts the delivered contract)
//   #705 correction: the pool dequeues Execution per POSTING (global FIFO), Discovery stays lane-owned -> check
// Real migrations, throw-away DB, no network, no live DB.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { setOnboardingState } from './support/lane-state-fixture.ts';
import { advanceLane, eligibleLanes, FAST_PATH_BATCH } from '../src/onboarding-orchestrator.ts';
import { runPoolPass } from '../src/onboarding-pool.ts';
import { readQueue } from '../src/onboarding-queues.ts';
import { listDue } from '../src/retrieval-retry-store.ts';
import { setOnboardingWorkerMaxima } from '../src/onboarding-worker-policy.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
/** Target not met yet = expected red (pass). Target met = the Task that delivered it must convert this to `check`. */
const knownRed = (targetMet: boolean, what: string) =>
  (targetMet ? fail(`TARGET NOW MET, flip to check(): ${what}`) : pass(`[red-before-green] target not met yet: ${what}`));

const dir = mkdtempSync(join(tmpdir(), 'scope-queue-contract-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const T0 = '2026-10-15T12:00:00.000Z';
const OLD = '2026-10-10T00:00:00.000Z';
try {
  const db = new DbDriver(join(dir, 'c.db'));
  const post = async (url: string, n: number, due: string, retryProvider: string) => {
    const id = (await enrichPosting(db, { origin: 'ats', url, provider: 'x', company: 'Acme', title: `Role ${n}`, snapshot: snap })).postingId!;
    await db.query("UPDATE retrieval_retries SET next_retry_at = ?, first_attempt_at = ?, provider = ? WHERE posting_id = ?", [due, due, retryProvider, id]);
    return id;
  };

  // ---------------------------------------------------------------------------------------------------------------
  console.log('\n[1] immediate routing (General Intake removed, Task #786)');
  await setOnboardingState(db, { provider: 'greenhouse-api' }, 'onboarded', { reason: 'test' });
  const knownNew = await post('https://boards.greenhouse.io/acme/jobs/1', 1, OLD, 'boards.greenhouse.io');
  const unknownNew = await post('https://fresh.example.org/job/2', 2, OLD, 'fresh.example.org');
  const execution = await readQueue(db, 'execution', T0, {});
  const discovery = await readQueue(db, 'discovery', T0, {});
  check(execution.rows.some((r) => r.postingId === knownNew),
    'a registered, unheld posting on an onboarded lane is routed at once to Execution (Known Strategy)');
  check(discovery.rows.some((r) => r.postingId === unknownNew),
    'a posting on an unknown lane is routed at once to Discovery (attempt_count 0 is not a separate intake queue)');

  // ---------------------------------------------------------------------------------------------------------------
  console.log('\n[2] blanket 24h in_review gate hides due work');
  await setOnboardingState(db, { provider: 'review.example.org' }, 'in_review', { reason: 'canary_stopped' });
  await db.query("UPDATE lane_strategy_catalog SET lifecycle_changed_at = '2026-10-15T11:00:00.000Z' WHERE lane = 'review.example.org'");
  const reviewed = await post('https://review.example.org/job/3', 3, OLD, 'review.example.org'); // due for days, lane reviewed 1h ago
  check((await eligibleLanes(db, T0)).includes('review.example.org'),
    'an in_review lane reviewed 1h ago with a retry due for 5 days is claimable: no blanket 24h gate (ADR-0072)');
  const adv = await advanceLane({ db, now: () => new Date(T0), log: () => undefined, execute: async () => undefined } as never, 'review.example.org');
  check(!(adv.action === 'skipped' && adv.reason === 'recovery_cooldown'), 'advanceLane no longer skips with recovery_cooldown (only absolute pacing/Retry-After/cooldown may delay due work)');
  check(typeof reviewed === 'number', 'fixture: the due posting exists');

  // ---------------------------------------------------------------------------------------------------------------
  console.log('\n[3] retry-first ordering vs FIFO by eligibility time');
  const never = await post('https://order.example.org/job/10', 10, '2026-10-01T00:00:00.000Z', 'order.example.org'); // due 14 days
  const attempted = await post('https://order.example.org/job/11', 11, '2026-10-14T00:00:00.000Z', 'order.example.org'); // due 1 day
  await db.query("UPDATE retrieval_retries SET attempt_count = 1, last_attempt_at = '2026-10-13T00:00:00.000Z' WHERE posting_id = ?", [attempted]);
  const order = (await listDue(db, { now: T0, provider: 'order.example.org' })).map((r) => r.postingId);
  check(order[0] === never && order[1] === attempted,
    'global Execution order is FIFO by eligibility time then id: the posting due 14 days ago is before the retry due 1 day ago (no retry-first bias)');

  // ---------------------------------------------------------------------------------------------------------------
  console.log('\n[4] lane-scoped claim limits Execution utilization');
  await setOnboardingWorkerMaxima(db, { execution: 6, discovery: 1, heavy: 1, retry: 1 }, T0);
  // Clean slate: only one known lane (greenhouse-api) with many due postings spread over four provider hosts / boards.
  await db.query('DELETE FROM retrieval_retries');
  await db.query("DELETE FROM lane_strategy_catalog WHERE lane <> 'greenhouse-api'"); // the catalog is the router's source
  const hosts = ['boards.greenhouse.io', 'job-boards.greenhouse.io', 'boards.eu.greenhouse.io', 'job-boards.eu.greenhouse.io'];
  const ids: number[] = [];
  for (let i = 0; i < 40; i++) {
    const host = hosts[i % hosts.length];
    const id = (await enrichPosting(db, { origin: 'ats', url: `https://${host}/board${i % 8}/jobs/${100 + i}`, provider: 'x', company: 'Acme', title: `G ${i}`, snapshot: snap })).postingId!;
    await db.query("INSERT INTO retrieval_retries (posting_id, provider, status, failure_class, attempt_count, first_attempt_at, next_retry_at, created_at, updated_at) VALUES (?, ?, 'pending', 'not_fetched', 0, ?, ?, ?, ?) ON CONFLICT(posting_id) DO UPDATE SET provider = excluded.provider, status = 'pending', attempt_count = 0, next_retry_at = excluded.next_retry_at, first_attempt_at = excluded.first_attempt_at",
      [id, host, OLD, OLD, OLD, OLD]);
    ids.push(id);
  }
  let inFlight = 0;
  let peak = 0;
  const batches: number[] = [];
  const deps = { db, now: () => new Date(T0), log: () => undefined, execute: async (r: { postingIds: number[] }) => {
    inFlight++; peak = Math.max(peak, inFlight); batches.push(r.postingIds.length);
    await new Promise((res) => setTimeout(res, 10));
    await db.query(`DELETE FROM retrieval_retries WHERE posting_id IN (${r.postingIds.map(() => '?').join(',')})`, r.postingIds);
    inFlight--;
  } } as never;
  const pool = await runPoolPass(deps, { workerPrefix: 'c' });
  const executedNow = batches.reduce((a, b) => a + b, 0);
  // Every worker class may help the Execution backlog (CLASS_SERVICE_ORDER), so the bound is the sum of the four maxima.
  // A slot is taken before its posting starts to execute, so the pool may count more than were executing at once.
  check(peak >= hosts.length && peak <= 9 && pool.maxConcurrent >= peak,
    `Execution is dequeued per POSTING: one known lane with due postings on ${hosts.length} provider hosts uses several slots at once (peak ${peak}, all workers 9)`);
  check(batches.length === 40 && batches.every((n) => n === 1) && executedNow === 40,
    'every posting is its own claim/dispatch (40 postings, 40 single-posting executions), none batched behind a lane claim');
  const claimsTable = await db.query<{ name: string }>("SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'retrieval_retries'");
  check(claimsTable.some((c) => c.name === 'lease_owner') && claimsTable.some((c) => c.name === 'lease_expires_at'),
    'retrieval work item persists a posting-level lease (owner + expiry) fenced against stale workers');

  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
