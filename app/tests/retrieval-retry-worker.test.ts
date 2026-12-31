// tests/retrieval-retry-worker.test.ts — Taiga SCOPE Story #495 / Task #497 (Issue #494, ADR-0062): the generic
// provider-aware retrieval retry worker. Injected clock and executors, throw-away databases, no network.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { createHostPacer, retrieveJobContent, type LadderOutcome, type StageExecutor } from '../src/retrieval-ladder.ts';
import { getRetry, registerRetry, resolveRetry } from '../src/retrieval-retry-store.ts';
import { runRetryCycle, decideOutcome, providerLaneKey, type RetryWorkerDeps } from '../src/retrieval-retry-worker.ts';
import { RETRY_CONFIG_SEED, parseRetryPolicy } from '../src/retrieval-retry-config.ts';
import { buildLadderDeps, runOnce } from '../src/retrieval-retry-run.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-retrieval-worker-'));
const snapshot = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const T0 = Date.parse('2026-10-13T12:00:00.000Z');
const MIN = 60_000;

const outcome = (o: Partial<LadderOutcome> & Pick<LadderOutcome, 'outcome' | 'reason'>): LadderOutcome => ({
  accepted: o.outcome === 'verified', stage: 'http', retrievalUrl: 'https://x.example/1', attempts: [], ...o,
});

try {
  let db = new DbDriver(join(dir, 'w.db'));
  const logs: { event: string; meta?: Record<string, unknown> }[] = [];
  let clock = T0;
  const add = async (host: string, n: number) => {
    const r = await enrichPosting(db, { origin: 'ats', url: `https://${host}/jobs/${n}`, provider: 'greenhouse-api', company: 'Acme', title: `Engineer ${n}`, snapshot });
    // Posting Enrichment registers a new posting at the door (Story #451); this suite registers its own records.
    await resolveRetry(db, r.postingId!);
    return r.postingId!;
  };
  const register = async (postingId: number, provider: string) => registerRetry(db, { postingId, provider, failureClass: 'rate_limited', httpStatus: 429, now: new Date(clock).toISOString() });
  const mk = (retrieve: RetryWorkerDeps['retrieve'], extra: Partial<RetryWorkerDeps> = {}): RetryWorkerDeps => ({
    mode: 'retry', db, now: () => new Date(clock), retrieve, log: (_l, event, meta) => logs.push({ event, meta }), random: () => 0.5, ...extra,
  });
  const setSetting = (k: string, v: string) => db.exec('UPDATE runtime_settings SET value = ? WHERE key = ?', [v, k]);

  console.log('\nLane keys');
  check(providerLaneKey('https://www.linkedin.com/jobs/view/1') === 'linkedin.com' && providerLaneKey('not a url') === 'unknown', 'the lane is the host without www');

  console.log('\nProviders run in parallel; one cooldown never stalls another');
  const li = [await add('www.linkedin.com', 1), await add('www.linkedin.com', 2)];
  const gh = [await add('boards.example.com', 3), await add('boards.example.com', 4)];
  for (const id of li) await register(id, 'linkedin.com');
  for (const id of gh) await register(id, 'boards.example.com');
  const inFlight = new Map<string, number>();
  const peak = new Map<string, number>();
  const calls: string[] = [];
  const timeline: string[] = [];
  const retrieve1: RetryWorkerDeps['retrieve'] = async (req) => {
    const lane = providerLaneKey(req.posting.url);
    calls.push(lane);
    timeline.push(`start:${lane}`);
    inFlight.set(lane, (inFlight.get(lane) ?? 0) + 1);
    peak.set(lane, Math.max(peak.get(lane) ?? 0, inFlight.get(lane)!));
    await new Promise((r) => setTimeout(r, 15));
    inFlight.set(lane, inFlight.get(lane)! - 1);
    timeline.push(`end:${lane}`);
    return lane === 'linkedin.com'
      ? outcome({ outcome: 'rate_limited', reason: 'http_429', accepted: false })
      : outcome({ outcome: 'verified', reason: 'title_match', page: { structured: true, titles: ['x'], textLength: 400, descriptionLength: 400, text: 'A real description of the job.', description: 'A real description of the job. '.repeat(10), descriptionSource: 'json-ld', company: 'Acme' } });
  };
  const c1 = await runRetryCycle(mk(retrieve1));
  const liLane = c1.lanes.find((l) => l.provider === 'linkedin.com')!;
  const ghLane = c1.lanes.find((l) => l.provider === 'boards.example.com')!;
  check(ghLane.verified === 2 && ghLane.attempted === 2, 'the healthy provider drains while the other is rate limited');
  check(liLane.attempted === 1 && liLane.retried === 1 && liLane.retried === 1, 'a 429 stops this Retry provider cycle after one request and reschedules only that posting');
  check(timeline.indexOf('start:boards.example.com') < timeline.indexOf('end:linkedin.com'), 'providers run in parallel: the second lane starts before the first one finished')
  check((peak.get('linkedin.com') ?? 0) <= 1 && (peak.get('boards.example.com') ?? 0) <= 1, 'concurrency inside a provider follows the configured value (1)');
  check(logs.some((e) => e.event === 'retry.item.throttled' && typeof e.meta?.leaseOwner === 'string'), 'every retry-worker item event inherits the canonical lease/worker identity for observability correlation');
  const first = (await getRetry(db, li[0]))!;
  check(first.status === 'throttled' && first.failureClass === 'rate_limited' && first.httpStatus === 429 && first.attemptCount === 1, 'a 429 makes the item throttled (Story #613), never expired, mismatched or exhausted');
  check(Date.parse(first.nextRetryAt!) === clock + 1 * MIN, 'the first backoff step is 1 minute');
  check((await getRetry(db, gh[0])) === null && (await getRetry(db, gh[1])) === null, 'verified records leave the queue');
  const facts = await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM posting_facts WHERE posting_id = ? AND extraction_method = ?', [gh[0], 'heuristic']);
  const live = await db.query<{ result: string; code: string }>('SELECT result, code FROM job_liveness WHERE posting_id = ?', [gh[0]]);
  check(facts[0].n === 1 && live[0]?.result === 'active' && live[0]?.code === 'retrieval_verified', 'a verified retrieval continues in the normal flow (facts + liveness)');
  check((await db.query('SELECT 1 FROM posting_revalidation WHERE posting_id = ? AND next_liveness_check IS NOT NULL', [gh[0]])).length === 1, 'a posting that became eligible is enrolled in periodic revalidation at once (Task #665)');

  console.log('\nRestart safety: posting retry schedule survives restart; there is no lane-wide cooldown');
  await db.close();
  db = new DbDriver(join(dir, 'w.db'));
  const db2 = db;
  const deps2 = mk(retrieve1);
  calls.length = 0;
  clock = T0 + 30_000;
  const c2 = await runRetryCycle(deps2);
  check((await getRetry(db2, li[0]))?.attemptCount === 1, 'after restart the throttled posting waits for its own next_retry_at while sibling work may continue');
  clock = T0 + 2 * MIN;
  const c3 = await runRetryCycle(deps2);
  check(((await getRetry(db2, li[0]))?.attemptCount ?? 0) >= 2 && c3.attempted >= 1, 'when the posting retry time arrives that posting resumes without a lane cooldown gate');

  console.log('\nBackoff steps, Retry-After and the cap');
  const seen: number[] = [];
  let guard = 0;
  let prev = clock;
  const only = (await db2.query<{ posting_id: number }>("SELECT posting_id FROM retrieval_retries WHERE status IN ('pending','throttled') ORDER BY posting_id")).map((r) => r.posting_id);
  await db2.exec('DELETE FROM retrieval_retries WHERE posting_id <> ?', [only[0]]);
    await db2.exec("UPDATE retrieval_retries SET attempt_count = 0, first_attempt_at = ?, next_retry_at = ?", [new Date(clock).toISOString(), new Date(clock).toISOString()]);
  await setSetting('retrieval_retry_max_attempts', '30');
  await setSetting('retrieval_retry_horizon_hours', '240');
  const d2 = { ...mk(async () => outcome({ outcome: 'rate_limited', reason: 'http_429', accepted: false })), db: db2 };
  while (guard++ < 9) {
        await runRetryCycle(d2);
    const r = (await getRetry(db2, only[0]))!;
    seen.push(Math.round((Date.parse(r.nextRetryAt!) - clock) / MIN));
    clock = Date.parse(r.nextRetryAt!);
    prev = clock;
  }
  check(seen.join() === '1,2,5,10,20,40,60,120,120', 'intervals follow 1, 2, 5, 10, 20, 40, 60, 120 minutes and stay at the cap');
  void prev;
  const withRetryAfter = { ...mk(async () => outcome({ outcome: 'rate_limited', reason: 'http_429', accepted: false, retryAfterSeconds: 7 * 60 })), db: db2 };
    await runRetryCycle(withRetryAfter);
  const ra = (await getRetry(db2, only[0]))!;
  check(Math.round((Date.parse(ra.nextRetryAt!) - clock) / MIN) === 7 && ra.retryAfterSeconds === 420, 'Retry-After beats the progressive step');
  clock = Date.parse(ra.nextRetryAt!);
  const huge = { ...mk(async () => outcome({ outcome: 'rate_limited', reason: 'http_429', accepted: false, retryAfterSeconds: 12 * 3600 })), db: db2 };
    await runRetryCycle(huge);
  const hr = (await getRetry(db2, only[0]))!;
  check(Math.round((Date.parse(hr.nextRetryAt!) - clock) / MIN) === 120, 'a 12 h Retry-After is capped at the configured 2 h');

  console.log('\nA real rate limit remains throttled; non-429 poison work may exhaust to Heavy');
  await setSetting('retrieval_retry_max_attempts', '2');
  await db2.exec("UPDATE retrieval_retries SET attempt_count = 1, retry_exhausted = FALSE, next_retry_at = ?", [new Date(clock).toISOString()]);
    const settled: string[] = [];
  const dEx = { ...mk(async () => outcome({ outcome: 'rate_limited', reason: 'http_429', accepted: false })), db: db2, onSettled: async (_d: DbDriver, r: { status: string; retryExhausted: boolean }) => { settled.push(`${r.status}:${r.retryExhausted}`); } };
  const cEx = await runRetryCycle(dEx);
  const ex = (await getRetry(db2, only[0]))!;
  check(cEx.lanes[0].exhausted === 0 && ex.status === 'throttled' && !ex.retryExhausted && ex.nextRetryAt !== null, 'past the configured bound a real 429 remains throttled with a next time; the schema never mixes throttled with Heavy exhaustion');
  check((await db2.query('SELECT 1 FROM postings WHERE id = ?', [only[0]])).length === 1, 'the posting is untouched');
  check(settled.length === 0, 'a throttled item is not a settled outcome: cleanup policies are not told');
  await db2.exec("UPDATE retrieval_retries SET attempt_count = 1, retry_exhausted = FALSE, next_retry_at = ?", [new Date(clock).toISOString()]);
    const dUnv = { ...mk(async () => outcome({ outcome: 'blocked', reason: 'bot_wall', accepted: false })), db: db2, onSettled: async (_d: DbDriver, r: { status: string; retryExhausted: boolean }) => { settled.push(`${r.status}:${r.retryExhausted}`); } };
  const cUnv = await runRetryCycle(dUnv);
  const unv = (await getRetry(db2, only[0]))!;
  check(cUnv.lanes[0].exhausted === 1 && unv.status === 'pending' && unv.retryExhausted && unv.nextRetryAt !== null && settled.length === 0,
    'a repeated non-429 poison item is marked retry_exhausted for Heavy Retrieval without deleting the posting');

  console.log('\nOutcome decisions (pure)');
  const policy = parseRetryPolicy(Object.fromEntries(RETRY_CONFIG_SEED));
  const ctx = { attemptsAfter: 1, firstAttemptAt: new Date(T0).toISOString(), now: new Date(T0), policy, laneFailuresAfter: 1 };
  check(decideOutcome(outcome({ outcome: 'listing_or_expired', reason: 'expired_redirect', accepted: false }), ctx).kind === 'terminal', 'a provider-proven expiry is terminal');
  const blk = decideOutcome(outcome({ outcome: 'blocked', reason: 'bot_wall', accepted: false }), ctx);
  const blkLaneHeavy = decideOutcome(outcome({ outcome: 'blocked', reason: 'bot_wall', accepted: false }), { ...ctx, laneFailuresAfter: 9 });
  check(blk.kind === 'retry' && blkLaneHeavy.kind === 'retry' && blkLaneHeavy.nextRetryAt === blk.nextRetryAt && Date.parse(blk.nextRetryAt) - T0 === 15_000,
    'a non-429 retry returns to the canonical 15-second baseline and ignores the lane failure count');
  const exp = decideOutcome(outcome({ outcome: 'listing_or_expired', reason: 'expired_redirect', accepted: false }), ctx);
  check(exp.kind === 'terminal' && exp.status === 'expired', 'proven expiry maps to expired');
  const noPage = decideOutcome(outcome({ outcome: 'listing_or_expired', reason: 'no_job_page', accepted: false }), ctx);
  check(noPage.kind === 'retry' && Date.parse(noPage.nextRetryAt) - T0 === 15_000, 'a listing without proof retries after the canonical 15-second baseline, never expiry or parking');
  const mm = decideOutcome(outcome({ outcome: 'mismatch', reason: 'title_contradicts', accepted: false, guard: { outcome: 'mismatch', accepted: false, evidence: { wantedKey: null, foundKey: null, idProof: false, titleState: 'mismatch', titleScore: 0.1, companyMatch: null, descriptionLength: 0, structured: true, reasons: ['title_contradicts'] } } }), ctx);
  check(mm.kind === 'terminal' && mm.status === 'mismatch' && mm.evidence !== null, 'a mismatch carries the guard evidence');
  const nf = decideOutcome(outcome({ outcome: 'unavailable', reason: 'http_404', accepted: false }), ctx);
  check(nf.kind === 'retry' && Date.parse(nf.nextRetryAt) - T0 === 15_000, 'a first HTTP 404 is retried after the canonical 15-second baseline, not decided');
  const nf2 = decideOutcome(outcome({ outcome: 'unavailable', reason: 'http_404', accepted: false }), { ...ctx, attemptsAfter: 2, previousReason: 'http_404' });
  check(nf2.kind === 'terminal' && nf2.status === 'expired' && nf2.reason === 'http_404_confirmed', 'consecutive HTTP 404 answers prove the posting is gone');
  const goneDecision = decideOutcome(outcome({ outcome: 'unavailable', reason: 'http_410', accepted: false }), ctx);
  check(goneDecision.kind === 'terminal' && goneDecision.status === 'expired' && goneDecision.reason === 'http_410', 'HTTP 410 (Gone) is proven expiry at once');
  check(decideOutcome(outcome({ outcome: 'rate_limited', reason: 'http_429', accepted: false }), { ...ctx, attemptsAfter: 5, previousReason: 'http_404' }).kind === 'throttled', 'HTTP 429 is never expiry');
  check(decideOutcome(outcome({ outcome: 'rate_limited', reason: 'http_429', accepted: false }), { ...ctx, attemptsAfter: 99, firstAttemptAt: new Date(T0 - 500 * 60 * MIN).toISOString() }).kind === 'throttled', 'a 429 is throttled even past every attempt and the horizon');
  const capped429 = decideOutcome(outcome({ outcome: 'rate_limited', reason: 'http_429', accepted: false }), { ...ctx, attemptsAfter: 99, random: () => 0.999 });
  check(capped429.kind === 'throttled' && Date.parse(capped429.nextRetryAt) - T0 <= policy.maxIntervalMinutes * MIN, '429 jitter never pushes the posting beyond the configured maximum interval');
  const oldCtx = { ...ctx, firstAttemptAt: new Date(T0 - 48 * 60 * MIN).toISOString() };
  check(decideOutcome(outcome({ outcome: 'unavailable', reason: 'http_404', accepted: false }), oldCtx).kind === 'retry', 'a first 404 on a record older than the horizon is retried once for confirmation, not exhausted');
  check(decideOutcome(outcome({ outcome: 'unavailable', reason: 'http_404', accepted: false }), { ...oldCtx, attemptsAfter: 2, previousReason: 'http_404' }).kind === 'terminal', 'the confirming second 404 on an old record is terminal expired');
  check(decideOutcome(outcome({ outcome: 'unavailable', reason: 'http_503', accepted: false }), oldCtx).kind === 'retry', 'Task #892: other failures past the horizon are retried, never exhausted');
  check(decideOutcome(outcome({ outcome: 'blocked', reason: 'challenge', accepted: false }), ctx).kind === 'retry', 'a challenge page retries on the ordinary baseline');
  check(decideOutcome(outcome({ outcome: 'unavailable', reason: 'request_failed', accepted: false }), ctx).kind === 'retry', 'a failed request retries on the ordinary baseline');

  console.log('\nThrough the real ladder and guard');
  await db2.exec('DELETE FROM retrieval_retries');
    await setSetting('retrieval_retry_max_attempts', '12');
  await setSetting('retrieval_retry_horizon_hours', '24');
  const url = (n: number) => `https://boards.greenhouse.io/acme/jobs/${n}`;
  const good = await add('boards.greenhouse.io/acme', 11);
  const gone = await add('boards.greenhouse.io/acme', 12);
  const wrong = await add('boards.greenhouse.io/acme', 13);
  const slow = await add('boards.greenhouse.io/acme', 14);
  const page = (title: string) => ({ structured: true, titles: [title], company: 'Acme', text: `${title} at Acme. ` + 'x'.repeat(400), textLength: 440, descriptionLength: 440, descriptionSource: 'json-ld' as const });
  const http: StageExecutor = {
    stage: 'http', applies: () => true,
    async run(u) {
      if (u.endsWith('/11')) return { retrievalUrl: u, finalUrl: u, httpStatus: 200, page: page('Engineer 11') };
      if (u.endsWith('/12')) return { retrievalUrl: u, finalUrl: `${u}?trk=expired_jd_redirect`, httpStatus: 200, page: null };
      if (u.endsWith('/13')) return { retrievalUrl: u, finalUrl: u, httpStatus: 200, page: page('Completely Different Role') };
      return { retrievalUrl: u, finalUrl: null, httpStatus: 429, page: null, retryAfterSeconds: 300 };
    },
  };
  const ladderDeps = { executors: [http], policy: { minSpacingMs: () => 0, retryAfterCeilingSeconds: 0 }, pacer: createHostPacer(() => clock, async () => undefined), sleep: async () => undefined };
  const real = mk((req) => retrieveJobContent(req, ladderDeps));
  for (const id of [good, gone, wrong, slow]) await register(id, 'boards.greenhouse.io');
  await setSetting('retrieval_retry_batch_size', '10');
  void url;
  const cr = await runRetryCycle(real);
  check((await getRetry(db2, good)) === null, 'a page the guard accepts resolves the record');
  check((await getRetry(db2, gone))!.status === 'expired' && (await db2.query('SELECT 1 FROM postings WHERE id = ?', [gone])).length === 1, 'a provider-proven expiry is recorded as expired and the posting is kept for the policy step');
  const wr = (await getRetry(db2, wrong))!;
  check(wr.status === 'mismatch' && wr.failureClass === 'mismatch', 'a page about another job is a mismatch with strong evidence');
  check((await getRetry(db2, slow))!.status === 'throttled' && cr.lanes[0].attempted >= 1, 'a 429 is throttled, never expired or mismatched');
  check(cr.lanes[0].attempted >= 3, 'the lane processed the items before the 429 stopped it');

  console.log('\nExecution shares provider capacity while keeping 429 posting-owned');
  await db2.exec('DELETE FROM retrieval_retries');
    const fastIds: number[] = [];
  for (let n = 31; n <= 33; n++) fastIds.push(await add('fast.example', n));
  for (const id of fastIds) await register(id, 'fast.example');
  let fastCur = 0, fastPeak = 0, fastCalls = 0;
  const fastLogStart = logs.length;
  const refusedSince = (start: number) => logs.slice(start).some((l) => l.event === 'retry.item.lease_unavailable');
  const fast = await runRetryCycle(mk(async (req) => {
    fastCalls++;
    fastCur++; fastPeak = Math.max(fastPeak, fastCur);
    // Hold the slot until another posting has been refused, so the result does not depend on how fast the machine is.
    for (const end = Date.now() + 5000; !refusedSince(fastLogStart) && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 5));
    fastCur--;
    if (req.posting.url.endsWith('/jobs/31')) return outcome({ outcome: 'rate_limited', reason: 'http_429', accepted: false, retryAfterSeconds: 60 });
    return outcome({ outcome: 'blocked', reason: 'bot_wall', accepted: false });
  }, { mode: 'execution', capacityLimit: 2 }));
  check(fast.attempted <= 2 && fastCalls <= 2 && fastPeak <= 2, 'Execution obeys the same learned provider-capacity ceiling as Retry instead of launching every due posting');
  check((await getRetry(db2, fastIds[0]))?.status === 'throttled', 'the 429 posting alone keeps its posting-owned throttled schedule');

  console.log('\nDiscovery cheap-path exhaustion hands the posting to Heavy Retrieval');
  await db2.exec('DELETE FROM retrieval_retries');
  const discoveryHeavy = await add('unknown-heavy.example', 41);
  await register(discoveryHeavy, 'unknown-heavy.example');
  const discovery = await runRetryCycle(mk(async () => outcome({ outcome: 'unavailable', reason: 'request_failed', accepted: false }), { mode: 'discovery', providers: ['unknown-heavy.example'], postingIds: [discoveryHeavy] }));
  const discoveryRow = await getRetry(db2, discoveryHeavy);
  check(discovery.attempted === 1 && discoveryRow?.retryExhausted === true && discoveryRow.status === 'pending', 'one exhausted cheap Discovery proof is persisted for Heavy Retrieval instead of looping Discovery');

  console.log('\nHeavy repair failure preserves a previously verified posting');
  await db2.exec('DELETE FROM retrieval_retries');
  const repair = await add('repair.example', 42);
  await db2.exec("UPDATE postings SET onboarding_hold = 'company_noncanonical' WHERE id = ?", [repair]);
  await db2.exec("INSERT INTO liveness_events (posting_id,result,code,reason,checked_at,evidence) VALUES (?, 'active', 'retrieval_verified', 'title_match', ?, NULL)", [repair, new Date(clock - MIN).toISOString()]);
  await register(repair, 'repair.example');
  await db2.exec("UPDATE retrieval_retries SET retry_exhausted = TRUE WHERE posting_id = ?", [repair]);
  const heavyRepair = await runRetryCycle(mk(async () => outcome({ outcome: 'unavailable', reason: 'request_failed', accepted: false }), { mode: 'heavy', providers: ['repair.example'], postingIds: [repair] }));
  const repairHold = (await db2.query<{ onboarding_hold: string | null }>('SELECT onboarding_hold FROM postings WHERE id = ?', [repair]))[0]?.onboarding_hold;
  check(heavyRepair.lanes[0]?.retried === 1 && (await getRetry(db2, repair)) === null && repairHold === 'company_noncanonical', 'an inconclusive Heavy repair removes only the repair attempt; prior verification and the content hold remain for the repair owner');

  console.log('\nVerified description is the job text, never the page chrome');
  await db2.exec('DELETE FROM retrieval_retries');
  const dsc = await add('www.linkedin.com/jobs/view', 4459375041);
  await register(dsc, 'linkedin.com');
  const chrome = 'Skip to main content Sign in Join now Email or phone Password ' + 'x'.repeat(300);
  const goodText = 'About the job: you will help students succeed. ' + 'y'.repeat(300);
  await runRetryCycle(mk(async () => outcome({ outcome: 'verified', reason: 'title_match', page: { structured: true, titles: ['x'], textLength: 900, descriptionLength: goodText.length, text: chrome, description: goodText, descriptionSource: 'linkedin-markup', company: 'Acme' } })));
  const dRow = await db2.query<{ description: string | null }>('SELECT description FROM posting_facts WHERE posting_id = ? ORDER BY id DESC LIMIT 1', [dsc]);
  check(dRow[0].description === goodText && !/Sign in/.test(dRow[0].description ?? ''), 'the stored description is the structured job text, not the page text');
  const raw = await add('www.linkedin.com/jobs/view', 4459375042);
  await register(raw, 'linkedin.com');
  await runRetryCycle(mk(async () => outcome({ outcome: 'verified', reason: 'title_match', page: { structured: true, titles: ['x'], textLength: 900, descriptionLength: 900, text: chrome, description: chrome, descriptionSource: 'body-text', company: null } })));
  const rRow = await db2.query<{ n: number }>("SELECT COUNT(*) AS n FROM posting_facts WHERE posting_id = ? AND extraction_method = 'heuristic'", [raw]);
  check(rRow[0].n === 0, 'a body-text page (no structured description) writes no description at all');

  console.log('\nAsync cancellation checks cannot overrun the due array');
  await db2.exec('DELETE FROM retrieval_retries');
  const raced: number[] = [];
  for (let i = 0; i < 8; i++) { const id = await add(`race.example.org`, 200 + i); raced.push(id); await register(id, 'race.example.org'); }
  let raceErrors = 0;
  const raceCycle = await runRetryCycle({ ...mk(async () => outcome({ outcome: 'unavailable', reason: 'request_failed', accepted: false })), db: db2, mode: 'discovery', providers: ['race.example.org'], postingIds: raced, shouldStop: async () => { await new Promise((r) => setTimeout(r, 1)); return false; }, log: (level) => { if (level === 'ERROR') raceErrors++; } });
  check(raceCycle.lanes[0].due === 8 && raceErrors === 0, 'parallel runners with an async shouldStop claim each due item at most once and never read past the array');

  await db2.exec('DELETE FROM retrieval_retries');
  await db2.close();

  console.log('\nEntry point');
  const prevLogDir = process.env.SCOPE_LOG_DIR;
  process.env.SCOPE_LOG_DIR = join(dir, 'logs');
  // runOnce is scoped-only (Task #837): the door and the self-audit belong to the pool's maintenance lanes. A scoped run of a lane with no work is empty.
  const entry = await runOnce(join(dir, 'w.db'), 'test-run', { providers: ['no-work.example.com'] });
  check(entry.lanes.length === 0 && entry.attempted === 0, 'runOnce reads the policy from the database and runs an (empty) scoped cycle');
  let refusedUnscoped = false;
  try { await runOnce(join(dir, 'w.db'), 'test-unscoped', { providers: [] }); } catch { refusedUnscoped = true; }
  check(refusedUnscoped, 'runOnce refuses an unscoped (whole-queue) run: there is no such mode any more');
  const ladderPolicy = parseRetryPolicy(Object.fromEntries(RETRY_CONFIG_SEED));
  const deps = buildLadderDeps(ladderPolicy, false, 'discovery');
  const heavyDeps = buildLadderDeps(ladderPolicy, false, 'heavy');
  check(deps.executors.map((e) => e.stage).join() === 'provider,http,firefox' && deps.policy.retryAfterCeilingSeconds === 0 && deps.policy.minSpacingMs('www.linkedin.com') === 0, 'Discovery is the unpaced fast ladder: provider/API -> HTTP/HTML -> Firefox');
  check(heavyDeps.executors.map((e) => e.stage).join() === 'webkit', 'Heavy Retrieval owns the expensive browser fallback instead of Discovery');
  if (prevLogDir === undefined) delete process.env.SCOPE_LOG_DIR; else process.env.SCOPE_LOG_DIR = prevLogDir;

  console.log('\nProvider-scoped canary (Task #607)');
  const dbS = new DbDriver(join(dir, 'w.db'));
  db = dbS;
  const scopedIds: number[] = [];
  for (let n = 900; n < 904; n++) scopedIds.push(await add('canary-a.example.com', n));
  const otherId = await add('canary-b.example.com', 950);
  clock += 10 * MIN;
  for (const id of scopedIds) await register(id, 'canary-a.example.com');
  await register(otherId, 'canary-b.example.com');
  const canarySeen: string[] = [];
  const spy: RetryWorkerDeps['retrieve'] = async (req) => { canarySeen.push(req.posting.url ?? ""); return outcome({ outcome: 'rate_limited', reason: 'http_429', accepted: false }); };
  const scoped = await runRetryCycle(mk(spy, { providers: ['canary-a.example.com'], maxItemsPerLane: 1 }));
  check(scoped.lanes.length === 1 && scoped.lanes[0].provider === 'canary-a.example.com', 'a provider-scoped cycle serves only that lane');
  check(canarySeen.length === 1 && canarySeen.every((u) => u.includes('canary-a.example.com')), 'the canary cap attempts one item and never touches another provider');
  canarySeen.length = 0;
  clock += 30 * MIN;
  const picked = await runRetryCycle(mk(spy, { providers: ['canary-a.example.com'], postingIds: [scopedIds[3]] }));
  check(picked.attempted === 1 && canarySeen.length === 1 && canarySeen[0].endsWith('/jobs/903'), 'a posting-id selection attempts exactly the chosen posting');
  await dbS.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
