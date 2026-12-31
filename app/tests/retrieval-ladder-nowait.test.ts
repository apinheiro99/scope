// tests/retrieval-ladder-nowait.test.ts — Taiga SCOPE Task #776 (Issue #775): a nonblocking ladder never sleeps. An unmet host spacing
// stops the ladder BEFORE the stage (no request, no attempt), persists the exact next stage on the posting and releases
// the lease; the resumed run continues at that stage without repeating completed ones. Fake clock, fake executors, throw-away DB.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { createHostPacer, retrieveJobContent, type LadderDeps, type LadderOutcome, type LadderStage, type StageExecutor, type StageResponse } from '../src/retrieval-ladder.ts';
import { getRetry, registerRetry, resolveRetry } from '../src/retrieval-retry-store.ts';
import { runRetryCycle, type RetryWorkerDeps } from '../src/retrieval-retry-worker.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const POSTING = { url: 'https://www.linkedin.com/jobs/view/4450823282', title: 'Senior Back-End Developer', company: 'Rumble' };
const URL1 = POSTING.url;
const challenge = (): StageResponse => ({ retrievalUrl: URL1, finalUrl: URL1, httpStatus: 403, challenged: true, page: { structured: false, titles: ['Just a moment...'], company: undefined, text: '', textLength: 16, descriptionLength: 0, descriptionSource: null } as never });
const good = (): StageResponse => ({ retrievalUrl: URL1, finalUrl: URL1, httpStatus: 200, page: { structured: true, titles: ['Senior Back-End Developer'], company: 'Rumble', text: '', textLength: 3000, descriptionLength: 1200, descriptionSource: 'linkedin-markup' } as never });
const tooMany = (ra: number): StageResponse => ({ retrievalUrl: URL1, finalUrl: URL1, httpStatus: 429, page: null, retryAfterSeconds: ra });

function fake(stage: LadderStage, r: StageResponse) {
  const calls: string[] = [];
  const exec: StageExecutor = { stage, applies: () => true, run: async (u) => { calls.push(u); return r; } };
  return { exec, calls };
}
function mkDeps(execs: ReturnType<typeof fake>[], clock: { t: number }, sleeps: number[], noWait: boolean, spacingMs = 60_000, ceiling = 60): LadderDeps {
  const sleep = async (ms: number) => { sleeps.push(ms); clock.t += ms; };
  return { executors: execs.map((e) => e.exec), policy: { minSpacingMs: () => spacingMs, retryAfterCeilingSeconds: ceiling }, pacer: createHostPacer(() => clock.t, sleep), sleep, noWait, now: () => clock.t };
}

const dir = mkdtempSync(join(tmpdir(), 'scope-ladder-nowait-'));
try {
  console.log('\nladder: unmet spacing stops BEFORE the stage, never sleeps');
  const clock = { t: 1_000_000 };
  const sleeps: number[] = [];
  const p = fake('provider', challenge()), h = fake('http', good());
  const o1 = await retrieveJobContent({ posting: POSTING }, mkDeps([p, h], clock, sleeps, true));
  check(sleeps.length === 0, 'no in-process sleep');
  check(p.calls.length === 1 && h.calls.length === 0, 'the first stage ran once; the paced stage made no request');
  check(!!o1.paced && o1.paced.resume.stage === 'http' && o1.paced.untilMs === clock.t + 60_000, 'the outcome carries the exact next stage and the time the spacing ends');
  check(o1.attempts.length === 1 && o1.attempts[0].stage === 'provider', 'only the stage that really ran is an attempt (nothing fabricated)');
  check(o1.paced?.resume.best?.stage === 'provider', 'the prior-stage verdict is carried');

  console.log('\nladder: the resumed run continues at the next stage');
  clock.t += 60_000;
  const p2 = fake('provider', challenge()), h2 = fake('http', good());
  const o2 = await retrieveJobContent({ posting: POSTING, resume: o1.paced!.resume }, mkDeps([p2, h2], clock, sleeps, true));
  check(p2.calls.length === 0 && h2.calls.length === 1, 'the completed stage is not repeated');
  check(o2.outcome === 'verified' && !o2.paced && o2.attempts.map((a) => a.stage).join() === 'provider,http', 'it finishes verified with the prior attempt kept');

  console.log('\nladder: a resumed run that finds nothing better keeps the earlier verdict');
  const clock2 = { t: 5_000_000 };
  const h3 = fake('http', challenge());
  const o3 = await retrieveJobContent({ posting: POSTING, resume: { stage: 'http', attempts: [{ stage: 'provider', ran: true, outcome: 'mismatch', reason: 'title_mismatch' }], best: { outcome: 'mismatch', reason: 'title_mismatch', stage: 'provider' } } }, mkDeps([fake('provider', challenge()), h3], clock2, [], true));
  check(o3.outcome === 'mismatch' && o3.stage === 'provider', 'the stronger earlier verdict survives a weaker later stage');

  console.log('\nladder: spacing is never shortened and a blocking caller still waits');
  const clock3 = { t: 9_000_000 };
  const s3: number[] = [];
  const a = fake('provider', challenge()), b = fake('http', good());
  const o4 = await retrieveJobContent({ posting: POSTING }, mkDeps([a, b], clock3, s3, false));
  check(o4.outcome === 'verified' && s3.length === 1 && s3[0] === 60_000, 'without noWait the pacer still waits the full spacing (manual runs unchanged)');

  console.log('\nladder: Retry-After is not slept in the nonblocking path');
  const clock4 = { t: 12_000_000 };
  const s4: number[] = [];
  const t = fake('http', tooMany(30));
  const o5 = await retrieveJobContent({ posting: POSTING }, mkDeps([t], clock4, s4, true, 0));
  check(s4.length === 0 && t.calls.length === 1 && o5.outcome === 'rate_limited' && o5.retryAfterSeconds === 30, 'the 429 is returned for the worker to schedule; no sleep, no second request');

  console.log('\nworker: a paced yield is posting-owned, not an attempt, releases the lease, then resumes');
  const db = new DbDriver(join(dir, 'w.db'));
  let now = Date.parse('2026-10-13T12:00:00.000Z');
  const post = await enrichPosting(db, { origin: 'ats', url: 'https://www.linkedin.com/jobs/view/1', provider: 'x', company: 'Acme', title: 'Engineer', snapshot: { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const } });
  await resolveRetry(db, post.postingId!);
  await registerRetry(db, { postingId: post.postingId!, provider: 'linkedin.com', failureClass: 'blocked', now: new Date(now).toISOString() });
  const seen: (LadderOutcome['paced'] | undefined | unknown)[] = [];
  const attempts: string[] = [];
  const until = now + 600_000;
  const resume = { stage: 'firefox' as const, attempts: [{ stage: 'http' as const, ran: true, outcome: 'blocked' as const, reason: 'http_403' }], best: { outcome: 'blocked' as const, reason: 'http_403', stage: 'http' as const } };
  const retrieve: RetryWorkerDeps['retrieve'] = async (req) => {
    seen.push(req.resume);
    if (!req.resume) return { outcome: 'blocked', accepted: false, stage: null, reason: 'paced_wait', retrievalUrl: URL1, attempts: resume.attempts, paced: { untilMs: until, resume } } as LadderOutcome;
    return { outcome: 'verified', accepted: true, stage: 'firefox', reason: 'title_match', retrievalUrl: URL1, attempts: [] } as LadderOutcome;
  };
  const deps: RetryWorkerDeps = { db, now: () => new Date(now), retrieve, log: () => undefined, random: () => 0.5, onAttempt: (e) => attempts.push(e.outcome), onVerified: async () => undefined };
  await runRetryCycle(deps);
  const rec = (await getRetry(db, post.postingId!))!;
  check(rec.attemptCount === 0 && rec.status === 'pending' && rec.reason === 'paced_wait' && rec.retryAfterSeconds == null, 'attempt_count stays 0; an ordinary paced wait stays pending (ADR-0083: throttled is rate-limit evidence only)');
  check(Date.parse(rec.nextRetryAt!) === until && (rec.evidence as { resume: { stage: string } }).resume.stage === 'firefox', 'due at the spacing end with the exact next stage persisted');
  check(attempts.length === 0, 'no attempt event is reported for a stage that never ran');
  check((await db.query<{ lease_owner: string | null }>('SELECT lease_owner FROM retrieval_retries WHERE posting_id = ?', [post.postingId!]))[0].lease_owner === null && rec.currentMethod === null, 'the lease and the live method are released');
  const runtimeCols = new Set((await db.query<{ c: string }>("SELECT column_name AS c FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='lane_strategy_runtime'")).map((x) => x.c));
  check(!runtimeCols.has('next_slot_at') && !runtimeCols.has('next_eligible_at'), 'the yield creates no lane-wide timing state');
  now = until + 1000;
  await runRetryCycle(deps);
  check(seen.length === 2 && (seen[1] as { stage: string }).stage === 'firefox', 'when due, the same item resumes at the persisted stage');
  check((await getRetry(db, post.postingId!)) === null, 'and settles (verified record leaves the queue)');

  console.log('\nworker: a worker that LOST its lease neither Waits nor reschedules the record');
  {
    const p2 = await enrichPosting(db, { origin: 'ats', url: 'https://jobs.lostlease.example/jobs/9', provider: 'x', company: 'Acme', title: 'Engineer', snapshot: { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const } });
    await resolveRetry(db, p2.postingId!);
    await registerRetry(db, { postingId: p2.postingId!, provider: 'jobs.lostlease.example', failureClass: 'blocked', now: new Date(now).toISOString() });
    const lostUntil = now + 900_000;
    const stolen: RetryWorkerDeps['retrieve'] = async () => {
      await db.exec("UPDATE retrieval_retries SET lease_owner = 'someone-else', lease_expires_at = '2999-01-01T00:00:00.000Z' WHERE posting_id = ?", [p2.postingId!]); // takeover mid-attempt
      return { outcome: 'blocked', accepted: false, stage: null, reason: 'paced_wait', retrievalUrl: 'https://jobs.lostlease.example/jobs/9', attempts: [], paced: { untilMs: lostUntil, resume } } as LadderOutcome;
    };
    await runRetryCycle({ ...deps, retrieve: stolen });
    const after = (await getRetry(db, p2.postingId!))!;
    check(after.status === 'pending' && after.reason !== 'paced_wait' && after.evidence == null, 'the stale worker did not turn the record into a Waiting yield');
    check(after.nextRetryAt !== new Date(lostUntil).toISOString(), 'and did not reschedule the posting after losing its lease');
  }
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
