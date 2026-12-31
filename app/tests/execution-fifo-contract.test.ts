// tests/execution-fifo-contract.test.ts — Taiga SCOPE Task #705 (Story #700, ADR-0072): global Execution FIFO shared by the
// scheduler and the queue read model, no retry-first bias, no starvation, transient General Intake, no blanket 24h, and a
// temporarily blocked lane is skipped without idling capacity. Real migrations, throw-away DB, no network.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { setOnboardingState } from './support/lane-state-fixture.ts';
import { activateLaneRecipe, laneSpec } from './support/lane-recipe-fixture.ts';
import { listDue, recordAttempt } from '../src/retrieval-retry-store.ts';
import { readQueue } from '../src/onboarding-queues.ts';
import { orderLanesByPick, runPoolPass } from '../src/onboarding-pool.ts';
import { compareExecutionOrder, EXECUTION_ORDER_SQL } from '../src/execution-order.ts';
import { setOnboardingWorkerMaxima } from '../src/onboarding-worker-policy.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-fifo-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const T0 = '2026-10-15T12:00:00.000Z';
const at = (s: number) => new Date(Date.parse(T0) + s * 1000).toISOString();
try {
  const db = new DbDriver(join(dir, 'f.db'));
  await setOnboardingState(db, { provider: 'greenhouse-api' }, 'onboarded', { reason: 'test' });
  await setOnboardingState(db, { provider: 'lever-api' }, 'onboarded', { reason: 'test' });
  const post = async (url: string, n: number, due: string, attempts = 0) => {
    const id = (await enrichPosting(db, { origin: 'ats', url, provider: 'x', company: 'Acme', title: `Role ${n}`, snapshot: snap })).postingId!;
    const host = new URL(url).hostname;
    await db.query('UPDATE retrieval_retries SET next_retry_at = ?, first_attempt_at = ?, attempt_count = ?, provider = ? WHERE posting_id = ?', [due, due, attempts, host, id]);
    return id;
  };

  console.log('\nscheduler and read model share one order');
  // inserted out of order, two lanes, a mix of never-attempted and already-attempted: eligibility time decides, nothing else
  const a = await post('https://boards.greenhouse.io/acme/jobs/1', 1, at(-300), 3);    // attempted, 5 min
  const b = await post('https://jobs.lever.co/acme/2', 2, at(-900), 0);                // never attempted, 15 min (oldest)
  const c = await post('https://boards.greenhouse.io/other/jobs/3', 3, at(-600), 0);   // never attempted, 10 min
  const d = await post('https://jobs.lever.co/zed/4', 4, at(-60), 1);                  // attempted, 1 min
  const expected = [b, c, a, d];
  const expectedExecution = [b, c];
  const expectedRetry = [a, d];
  const sched = (await listDue(db, { now: T0 })).map((r) => r.postingId);
  const executionQueue = (await readQueue(db, 'execution', T0, {})).rows.filter((r) => r.runnable).map((r) => r.postingId);
  const retryQueue = (await readQueue(db, 'retry', T0, {})).rows.filter((r) => r.runnable).map((r) => r.postingId);
  check(JSON.stringify(sched) === JSON.stringify(expected), 'scheduler (listDue) serves strict FIFO by eligibility time: a never-attempted older posting is not behind a retry');
  check(JSON.stringify(executionQueue) === JSON.stringify(expectedExecution), 'Execution queue contains first-attempt work in canonical eligibility order');
  check(JSON.stringify(retryQueue) === JSON.stringify(expectedRetry), 'Delayed Retry contains previously-attempted work in canonical eligibility order');
  check(JSON.stringify((await readQueue(db, 'execution', T0, {})).rows.filter((r) => r.runnable).map((r) => r.position)) === JSON.stringify([1, 2]), 'Execution runnable positions are 1..n inside its own class');
  check(JSON.stringify((await readQueue(db, 'retry', T0, {})).rows.filter((r) => r.runnable).map((r) => r.position)) === JSON.stringify([1, 2]), 'Retry runnable positions are 1..n inside its own class');
  const kq = await readQueue(db, 'execution', T0, {});
  const dq = await readQueue(db, 'discovery', T0, {});
  check(kq.name === 'Execution Queue' && dq.name === 'Discovery Queue' && true,
    'product names: Execution Queue and Discovery Queue (Recovery is a reason, not a queue; General Intake was removed, Task #786)');
  check(EXECUTION_ORDER_SQL === 'COALESCE(next_retry_at, first_attempt_at), posting_id'
    && compareExecutionOrder({ queuedAt: at(-1), postingId: 9 }, { queuedAt: at(0), postingId: 1 }) < 0
    && compareExecutionOrder({ queuedAt: at(0), postingId: 1 }, { queuedAt: at(0), postingId: 2 }) < 0, 'the shared helper is eligibility time then posting id');
  const lanes = await orderLanesByPick(db, ['greenhouse-api', 'lever-api'], new Map([['greenhouse-api', 'execution' as const], ['lever-api', 'execution' as const]]), T0);
  check(lanes[0] === 'lever-api', 'lane dispatch follows the head posting of the same order (lever head is the global oldest)');

  console.log('\nno starvation; a recoverable posting rotates behind eligible work');
  const first = (await listDue(db, { now: T0, limit: 1 }))[0].postingId;
  check(first === b, 'the oldest eligible posting is always first, however many newer arrive');
  await recordAttempt(db, b, { status: 'pending', failureClass: 'unavailable', nextRetryAt: at(3600), now: T0 });
  const after = (await listDue(db, { now: T0 })).map((r) => r.postingId);
  check(!after.includes(b) && after[0] === c, 'an inconclusive posting leaves the due set (it is eligible later) and the next oldest is served');
  const later = (await listDue(db, { now: at(7200) })).map((r) => r.postingId);
  check(later[later.length - 1] === b, 'when it becomes eligible again it is behind the work eligible earlier (FIFO rotation)');

  console.log('\nimmediate routing (no General Intake)');
  const raw = (await enrichPosting(db, { origin: 'ats', url: 'https://boards.greenhouse.io/acme/jobs/50', provider: 'x', company: 'Acme', title: 'Fresh', snapshot: snap })).postingId!;
  const executionNow = await readQueue(db, 'execution', '2099-01-01T00:00:00.000Z', {});
  check(executionNow.rows.some((r) => r.postingId === raw),
    'a posting created through the hand-off is registered and routes into Execution once its posting-owned eligibility time is open');

  console.log('\nlegacy lane Retry-After does not gate known-strategy Execution');
  const db2 = new DbDriver(join(dir, 'g.db'));
  await setOnboardingWorkerMaxima(db2, { execution: 6, discovery: 2, heavy: 1, retry: 1 }, T0);
  for (let i = 1; i <= 8; i++) {
    const host = `ln${i}.example.org`;
    await setOnboardingState(db2, { provider: host }, 'onboarded', { reason: 'test' });
    await activateLaneRecipe(db2, laneSpec(host), T0); // the real submit -> run-bound proof -> activate chain (a raw active recipe row is not Execution proof since #893)
    const id = (await enrichPosting(db2, { origin: 'ats', url: `https://${host}/j/1`, provider: 'x', company: 'Acme', title: 'R', snapshot: snap })).postingId!;
    // ln1 is the OLDEST eligible work, but its lane is held by Retry-After
    await db2.query('UPDATE retrieval_retries SET next_retry_at = ?, first_attempt_at = ?, provider = ? WHERE posting_id = ?', [at(-1000 + i), at(-1000 + i), host, id]);
  }
  const ran: string[] = [];
  const dequeued: string[] = [];
  let inFlight = 0;
  let peak = 0;
  const res = await runPoolPass({
    db: db2, now: () => new Date(T0), log: (event: string, meta?: Record<string, unknown>) => {
      if (event === 'trace.item.dequeued') dequeued.push(String(meta?.lane ?? meta?.key ?? ''));
    },
    execute: async (r: { lanes: string[]; postingIds: number[] }) => {
      inFlight++; peak = Math.max(peak, inFlight); ran.push(...r.lanes);
      await new Promise((ok) => setTimeout(ok, 15));
      await db2.query(`DELETE FROM retrieval_retries WHERE posting_id IN (${r.postingIds.map(() => '?').join(',')})`, r.postingIds);
      inFlight--;
    },
  } as never, { workerPrefix: 'fifo' });
  check(ran.includes('ln1.example.org'), 'the oldest known-strategy lane still runs despite a retired lane hold');
  // Idle workers of the other classes help the Execution queue (CLASS_SERVICE_ORDER): the bound is the sum of the four maxima.
  check(dequeued.slice(0, 6).length === 6 && ran.length === 8 && res.maxConcurrent <= 10,
    'all eight due Execution postings are served while concurrency stays within the workers of all classes');
  check(res.lanes.some((l) => l.lane === 'ln1.example.org' && l.disposition === 'executed') && res.lanes.every((l) => l.disposition === 'executed'), 'legacy lane holds do not turn Execution work into Waiting');

  console.log('\nExecution ignores legacy lane pacing; only posting eligibility can delay it');
  const db3 = new DbDriver(join(dir, 'h.db'));
  await setOnboardingWorkerMaxima(db3, { execution: 2, discovery: 1, heavy: 1, retry: 1 }, T0);
  await setOnboardingState(db3, { provider: 'greenhouse-api' }, 'onboarded', { reason: 'test' });
  await setOnboardingState(db3, { provider: 'lever-api' }, 'onboarded', { reason: 'test' });
  await setOnboardingState(db3, { provider: 'ashby-api' }, 'onboarded', { reason: 'test' });
  const hostsP = ['boards.greenhouse.io', 'jobs.lever.co', 'jobs.ashbyhq.com'];
  const pid: number[] = [];
  for (let i = 0; i < 6; i++) {
    const host = hostsP[i % 3];
    const id = (await enrichPosting(db3, { origin: 'ats', url: `https://${host}/b${i}/jobs/${i}`, provider: 'x', company: 'Acme', title: `P${i}`, snapshot: snap })).postingId!;
    await db3.query('UPDATE retrieval_retries SET next_retry_at = ?, first_attempt_at = ?, provider = ?, attempt_count = 1 WHERE posting_id = ?', [at(-1000 + i), at(-1000 + i), host, id]);
    await db3.query('UPDATE retrieval_retries SET attempt_count = 0 WHERE posting_id = ?', [id]);
    pid.push(id);
  }
  const ran3: number[] = [];
  const r3 = await runPoolPass({
    db: db3, now: () => new Date(T0), log: () => undefined,
    execute: async (r: { postingIds: number[] }) => { ran3.push(...r.postingIds); await db3.query(`DELETE FROM retrieval_retries WHERE posting_id IN (${r.postingIds.map(() => '?').join(',')})`, r.postingIds); },
  } as never, { workerPrefix: 'pace' });
  check(ran3.length === 6 && pid.every((i) => ran3.includes(i)), 'all due Execution postings run even when a retired lane pacing slot is in the future');
  check(r3.lanes.length === 6 && r3.lanes.every((l) => l.disposition === 'executed'), 'legacy lane pacing consumes no Execution slot and yields no posting');
  const timingCols = new Set((await db3.query<{ c: string }>("SELECT column_name AS c FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='lane_strategy_runtime'")).map((x) => x.c));
  check(!timingCols.has('next_slot_at') && !timingCols.has('next_eligible_at'), 'Execution has no lane timing state to consult or mutate');
  console.log('\nan Execution claim that attempts nothing is reported as claimed elsewhere, never executed');
  const db4 = new DbDriver(join(dir, 'i.db'));
  await setOnboardingState(db4, { provider: 'greenhouse-api' }, 'onboarded', { reason: 'test' });
  const rp = (await enrichPosting(db4, { origin: 'ats', url: 'https://boards.greenhouse.io/acme/jobs/700', provider: 'x', company: 'Acme', title: 'Refused', snapshot: snap })).postingId!;
  await db4.query('UPDATE retrieval_retries SET next_retry_at = ?, first_attempt_at = ?, provider = ?, attempt_count = 1 WHERE posting_id = ?', [at(-100), at(-100), 'boards.greenhouse.io', rp]);
  await db4.query('UPDATE retrieval_retries SET attempt_count = 0 WHERE posting_id = ?', [rp]);
  const r4 = await runPoolPass({
    db: db4, now: () => new Date(T0), log: () => undefined,
    execute: async () => ({ attempted: 0 }), // the claim was refused as paced: nothing was attempted
  } as never, { workerPrefix: 'refused' });
  check(r4.lanes.some((l) => l.disposition === 'claimed_elsewhere') && !r4.lanes.some((l) => l.disposition === 'executed'),
    'an Execution posting whose worker attempted nothing is claimed_elsewhere, not executed or paced');
  console.log('\na freshly due Execution posting is served while Discovery is saturated (class isolation)');
  const db5 = new DbDriver(join(dir, 'j.db'));
  await setOnboardingWorkerMaxima(db5, { execution: 1, discovery: 2, heavy: 1, retry: 1 }, T0);
  await setOnboardingState(db5, { provider: 'greenhouse-api' }, 'onboarded', { reason: 'test' });
  for (let i = 1; i <= 4; i++) {
    const id = (await enrichPosting(db5, { origin: 'ats', url: `https://disc${i}.example.org/job/1`, provider: 'x', company: 'Acme', title: `D${i}`, snapshot: snap })).postingId!;
    await db5.query('UPDATE retrieval_retries SET next_retry_at = ?, first_attempt_at = ?, provider = ?, attempt_count = 1 WHERE posting_id = ?', [at(-500), at(-500), `disc${i}.example.org`, id]);
  }
  const events: string[] = [];
  const pass5 = runPoolPass({
    db: db5, now: () => new Date(T0), log: () => undefined,
    execute: async (r: { runId: number; postingIds: number[] }) => {
      if (r.runId > 0) { events.push('disc'); await new Promise((ok) => setTimeout(ok, 2500)); return; } // a Discovery step: long
      events.push(`exec:${r.postingIds.join(',')}`);
      await db5.query(`DELETE FROM retrieval_retries WHERE posting_id IN (${r.postingIds.map(() => '?').join(',')})`, r.postingIds);
    },
  } as never, { workerPrefix: 'resv' });
  await new Promise((ok) => setTimeout(ok, 500)); // both Discovery slots are now inside long steps
  const late = (await enrichPosting(db5, { origin: 'ats', url: 'https://boards.greenhouse.io/acme/jobs/9001', provider: 'x', company: 'Acme', title: 'Late', snapshot: snap })).postingId!;
  await db5.query('UPDATE retrieval_retries SET next_retry_at = ?, first_attempt_at = ?, provider = ?, attempt_count = 1 WHERE posting_id = ?', [at(-10), at(-10), 'boards.greenhouse.io', late]);
  await db5.query('UPDATE retrieval_retries SET attempt_count = 0 WHERE posting_id = ?', [late]);
  await pass5;
  const execAt = events.indexOf(`exec:${late}`);
  const lastDisc = events.lastIndexOf('disc');
  check(execAt >= 0 && execAt < lastDisc,
    'a posting that became due mid-pass is dequeued while Discovery remains saturated, without sharing or stealing its slots');
  console.log('\na future-due Execution posting is re-offered when its posting eligibility opens, within the same pass');
  const db7 = new DbDriver(join(dir, 'l.db'));
  await setOnboardingWorkerMaxima(db7, { execution: 1, discovery: 2, heavy: 1, retry: 1 }, T0);
  await setOnboardingState(db7, { provider: 'greenhouse-api' }, 'onboarded', { reason: 'test' });
  for (let i = 1; i <= 2; i++) {
    const id = (await enrichPosting(db7, { origin: 'ats', url: `https://disc${i}.example.org/job/1`, provider: 'x', company: 'Acme', title: `D${i}`, snapshot: snap })).postingId!;
    await db7.query('UPDATE retrieval_retries SET next_retry_at = ?, first_attempt_at = ?, provider = ?, attempt_count = 1 WHERE posting_id = ?', [at(-500), at(-500), `disc${i}.example.org`, id]);
  }
  const pacedP = (await enrichPosting(db7, { origin: 'ats', url: 'https://boards.greenhouse.io/acme/jobs/777', provider: 'x', company: 'Acme', title: 'PacedLater', snapshot: snap })).postingId!;
  await db7.query('UPDATE retrieval_retries SET next_retry_at = ?, first_attempt_at = ?, provider = ?, attempt_count = 0 WHERE posting_id = ?', [at(60), at(-100), 'boards.greenhouse.io', pacedP]);
  let clock = new Date(T0).getTime();
  const ev7: string[] = [];
  const pass7 = runPoolPass({
    db: db7, now: () => new Date(clock), log: () => undefined,
    execute: async (r: { runId: number; postingIds: number[] }) => {
      if (r.runId > 0) { ev7.push('disc'); await new Promise((ok) => setTimeout(ok, 3500)); return; }
      ev7.push(`exec:${r.postingIds.join(',')}`);
      await db7.query(`DELETE FROM retrieval_retries WHERE posting_id IN (${r.postingIds.map(() => '?').join(',')})`, r.postingIds);
    },
  } as never, { workerPrefix: 'reoffer' });
  await new Promise((ok) => setTimeout(ok, 1200)); // posting is not due yet; Discovery steps are still running
  check(!ev7.includes(`exec:${pacedP}`), 'while next_retry_at is still in the future the posting is not executed');
  clock += 120_000; // posting eligibility opens mid-pass
  await pass7;
  check(ev7.includes(`exec:${pacedP}`), 'once next_retry_at is due the posting is re-offered and executed in the same pass (not parked until the next pass)');
  await db7.close();
  console.log('\noperational trace: correlated decisions through the logger, ids and reasons only');
  const db6 = new DbDriver(join(dir, 'k.db'));
  await setOnboardingState(db6, { provider: 'greenhouse-api' }, 'onboarded', { reason: 'test' });
  const tp = (await enrichPosting(db6, { origin: 'ats', url: 'https://boards.greenhouse.io/acme/jobs/55', provider: 'x', company: 'Acme', title: 'Traced', snapshot: snap })).postingId!;
  await db6.query('UPDATE retrieval_retries SET next_retry_at = ?, first_attempt_at = ?, provider = ?, attempt_count = 1 WHERE posting_id = ?', [at(-100), at(-100), 'boards.greenhouse.io', tp]);
  await db6.query('UPDATE retrieval_retries SET attempt_count = 0 WHERE posting_id = ?', [tp]);
  const logged: { event: string; meta: Record<string, unknown> }[] = [];
  await runPoolPass({
    db: db6, now: () => new Date(T0), log: (event: string, meta?: Record<string, unknown>) => { logged.push({ event, meta: meta ?? {} }); },
    execute: async (r: { postingIds: number[] }) => { await db6.query(`DELETE FROM retrieval_retries WHERE posting_id IN (${r.postingIds.map(() => '?').join(',')})`, r.postingIds); },
  } as never, { workerPrefix: 'trace' });
  const tr = logged.filter((l) => l.event.startsWith('trace.'));
  const ids = new Set(tr.map((l) => l.meta.passId));
  check(ids.size === 1 && ['trace.pass.start', 'trace.item.dequeued', 'trace.item.result', 'trace.pass.end'].every((e) => tr.some((l) => l.event === e)),
    'a pass emits correlated start / dequeue / result / end events under one passId');
  const start = tr.find((l) => l.event === 'trace.pass.start')!.meta;
  check((start.queued as { executionPostings: number }).executionPostings === 1 && start.executionZeroReason === null, 'pass.start explains the queue composition and why Execution is (not) zero');
  const itemRes = tr.find((l) => l.event === 'trace.item.result')!.meta;
  check(itemRes.disposition === 'executed' && Array.isArray(itemRes.postingIds) && (itemRes.postingIds as number[])[0] === tp, 'item.result carries the disposition and posting id');
  check(!/https?:\/\/|password|token|secret/i.test(JSON.stringify(tr)), 'the trace holds ids, groups, reasons and counts only (no URLs or secrets)');
  await db6.close();
  await db5.close();
  await db4.close();
  await db3.close();
  await db2.close();
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
