// tests/retrieval-intake.test.ts — Taiga SCOPE Story #451 (ADR-0063): the door of the one canonical retrieval flow.
// Every unverified posting is registered in the Story #495 queue; the worker serves it at the provider's pace; the Inbox
// read model lists verified postings only. Throw-away databases, injected clock and ladder, no network.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { registerUnverifiedPostings } from '../src/retrieval-intake.ts';
import { getRetry, listDue, registerRetry } from '../src/retrieval-retry-store.ts';
import { runRetryCycle, providerLaneKey, type RetryWorkerDeps } from '../src/retrieval-retry-worker.ts';
import type { LadderOutcome } from '../src/retrieval-ladder.ts';
import { listPostingsAsync } from '../src/lib/read/postings.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-retrieval-intake-'));
const snapshot = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const T0 = Date.parse('2026-10-13T12:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const outcome = (o: Partial<LadderOutcome> & Pick<LadderOutcome, 'outcome' | 'reason'>): LadderOutcome => ({
  accepted: o.outcome === 'verified', stage: 'http', retrievalUrl: 'https://x.example/1', attempts: [], ...o,
});

try {
  const db = new DbDriver(join(dir, 'i.db'));
  // Story #611: this suite is about the retrieval door, not trust; the entry gate has its own suite (onboarding-entry-gate).
  await db.query("UPDATE runtime_settings SET value = '0' WHERE key = 'provider_onboarding_gate_enabled'");
  let clock = T0;
  let n = 0;
  const add = async (host: string) => {
    n++;
    return (await enrichPosting(db, { origin: 'ats', url: `https://${host}/jobs/${n}`, provider: 'greenhouse-api', company: 'Acme', title: `Engineer ${n}`, snapshot })).postingId!;
  };
  const inbox = async () => (await listPostingsAsync(db, { states: ['pending'], limit: 1000 })).items.map((i) => i.id);
  const mk = (retrieve: RetryWorkerDeps['retrieve']): RetryWorkerDeps => ({ db, now: () => new Date(clock), retrieve, log: () => {} });
  const setSetting = (k: string, v: string) => db.exec('UPDATE runtime_settings SET value = ? WHERE key = ?', [v, k]);

  console.log('\nA new posting enters the process at the door');
  const fresh = await add('boards.example.com');
  const rec = (await getRetry(db, fresh))!;
  check(rec.status === 'pending' && rec.provider === 'boards.example.com' && rec.failureClass === 'not_fetched' && rec.reason === 'new_posting' && rec.attemptCount === 0,
    'enrichment registers it as not fetched, in its provider lane');
  check(!(await inbox()).includes(fresh), 'and it is not in the Inbox before it is verified');

  console.log('\nA tracking link never enters retrieval');
  const click = await add('clicks.alerts.myjobhelper.com/f');
  const holdOf = async () => (await db.query<{ h: string | null }>('SELECT onboarding_hold AS h FROM postings WHERE id = ?', [click]))[0].h;
  check((await getRetry(db, click)) === null && (await holdOf()) === 'tracking_link', 'it is held as tracking_link and not registered');
  await db.exec("INSERT INTO retrieval_retries (posting_id, provider, status, failure_class, attempt_count, first_attempt_at, next_retry_at, created_at, updated_at) VALUES (?, 'clicks.alerts.myjobhelper.com', 'pending', 'not_fetched', 0, ?, ?, ?, ?)", [click, iso(T0), iso(T0), iso(T0), iso(T0)]);
  await registerUnverifiedPostings(db, { now: iso(T0) });
  check((await getRetry(db, click)) === null, 'a record from before the rule is retired by the sweep');

  console.log('\nThe backlog goes through the same door, once');
  await db.exec('DELETE FROM retrieval_retries'); // postings that existed before the door (the legacy backlog)
  const legacy: number[] = [];
  for (let i = 0; i < 6; i++) legacy.push(await add(i % 2 ? 'a.example.com' : 'b.example.com'));
  await db.exec('DELETE FROM retrieval_retries');
  const verifiedBefore = await add('v.example.com');
  await db.exec('DELETE FROM retrieval_retries WHERE posting_id = ?', [verifiedBefore]);
  await db.exec("INSERT INTO liveness_events (posting_id, result, code, reason, checked_at) VALUES (?, 'active', 'retrieval_verified', 'seed', ?)", [verifiedBefore, iso(T0)]);
  const processed = await add('p.example.com');
  await db.exec("DELETE FROM retrieval_retries WHERE posting_id = ?", [processed]);
  await db.exec("UPDATE postings SET queue_state = 'processed' WHERE id = ?", [processed]);
  check(!(await inbox()).some((id) => legacy.includes(id)), 'unregistered, unverified backlog is already outside the Inbox');
  check((await inbox()).includes(verifiedBefore), 'a posting that passed verification is in the Inbox');

  const r1 = await registerUnverifiedPostings(db, { now: iso(T0) });
  check(r1.eligible === 7 && r1.registered === 7, 'every queued, unverified posting is registered (the six legacy ones and the one registered earlier)');
  const reg = await Promise.all(legacy.map((id) => getRetry(db, id)));
  check(reg.every((r) => r && r.status === 'pending' && r.reason === 'backlog' && r.failureClass === 'not_fetched' && r.nextRetryAt === iso(T0)),
    'as backlog, due at once, with no attempts');
  check((await getRetry(db, verifiedBefore)) === null && (await getRetry(db, processed)) === null, 'verified and non-queued postings are left alone');
  const r2 = await registerUnverifiedPostings(db, { now: iso(T0 + 1000) });
  check(r2.registered === 0 && r2.eligible === 0, 'a second run registers nothing (idempotent, resumable)');
  const touched = (await getRetry(db, legacy[0]))!;
  await registerRetry(db, { postingId: legacy[0], provider: 'other', failureClass: 'x', now: iso(T0 + 5000) });
  check((await getRetry(db, legacy[0]))!.provider === touched.provider, 'an existing record is never reset by a producer');

  console.log('\nA mid-run failure rolls back');
  const extra = [await add('r.example.com'), await add('r.example.com')];
  await db.exec('DELETE FROM retrieval_retries WHERE posting_id IN (?, ?)', extra);
  await db.exec("CREATE OR REPLACE FUNCTION scope_test_retry_boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.posting_id = " + extra[1] + " THEN RAISE EXCEPTION 'boom'; END IF; RETURN NEW; END $$");
  await db.exec("CREATE TRIGGER boom BEFORE INSERT ON retrieval_retries FOR EACH ROW EXECUTE FUNCTION scope_test_retry_boom()");
  let threw = false;
  try { await registerUnverifiedPostings(db, { now: iso(T0) }); } catch { threw = true; }
  check(threw && (await getRetry(db, extra[0])) === null, 'the whole registration is undone');
  await db.exec('DROP TRIGGER boom ON retrieval_retries; DROP FUNCTION scope_test_retry_boom()');
  check((await registerUnverifiedPostings(db, { now: iso(T0) })).registered === 2, 'and it completes on the next run');

  console.log('\nService order is canonical FIFO; no backlog reservation knob remains');
  await db.exec('DELETE FROM retrieval_retries');
  const lane = 'q.example.com';
  const ids: Record<string, number[]> = { retry: [], fresh: [], backlog: [] };
  for (const kind of ['backlog', 'backlog', 'backlog', 'fresh', 'fresh', 'retry'] as const) {
    const id = await add(lane);
    await db.exec('DELETE FROM retrieval_retries WHERE posting_id = ?', [id]);
    await registerRetry(db, { postingId: id, provider: lane, failureClass: 'not_fetched', reason: kind === 'backlog' ? 'backlog' : kind === 'fresh' ? 'new_posting' : 'http_429', now: iso(T0) });
    if (kind === 'retry') await db.exec('UPDATE retrieval_retries SET attempt_count = 2 WHERE posting_id = ?', [id]);
    ids[kind].push(id);
  }
  const kindOf = (id: number) => (ids.retry.includes(id) ? 'retry' : ids.fresh.includes(id) ? 'fresh' : 'backlog');
  // Task #705 (ADR-0072): ONE global FIFO by eligibility time then posting id; an earlier attempt is not an ordering key.
  const fifo = async (limit: number) => (await listDue(db, { now: iso(T0), provider: lane, limit })).map((r) => r.postingId);
  const canonical = (await db.query<{ posting_id: number }>(
    "SELECT posting_id FROM retrieval_retries WHERE provider = ? AND status IN ('pending','throttled') AND next_retry_at <= ? ORDER BY COALESCE(next_retry_at, first_attempt_at), posting_id", [lane, iso(T0)])).map((r) => r.posting_id);
  check(JSON.stringify(await fifo(6, 0)) === JSON.stringify(canonical.slice(0, 6)), 'due records are served in the canonical FIFO order (eligibility time, then posting id)');
  check(JSON.stringify(await fifo(3, 1)) === JSON.stringify(await fifo(3)), 'the backlog reserve no longer reorders anything: FIFO needs no reservation');
  // an already-attempted retry that became eligible AFTER the backlog rotates behind it
  const retryId = ids.retry[0];
  const backlogId = ids.backlog[0];
  await db.exec('UPDATE retrieval_retries SET next_retry_at = ? WHERE posting_id = ?', [iso(T0 - 60_000), backlogId]);
  const rotated = await fifo(20, 0);
  check(rotated.indexOf(backlogId) < rotated.indexOf(retryId), 'older eligible backlog is served before a retry that became eligible later (no retry-first bias)');
  check((await fifo(5, 5)).length === 5, 'a limit still fills the batch');

  console.log('\nLanes are bounded and served in rotation');
  await db.exec('DELETE FROM retrieval_retries');
  const hosts = ['h1.example.com', 'h2.example.com', 'h3.example.com', 'h4.example.com', 'h5.example.com'];
  for (const h of hosts) {
    const id = await add(h);
    await db.exec('DELETE FROM retrieval_retries WHERE posting_id = ?', [id]);
    await registerRetry(db, { postingId: id, provider: h, failureClass: 'not_fetched', reason: 'backlog', now: iso(clock) });
  }
  await setSetting('retrieval_retry_max_parallel_lanes', '2');
  let inFlight = 0;
  let peak = 0;
  const served: string[] = [];
  const retrieve = async (req: { posting: { url: string } }) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    served.push(providerLaneKey(req.posting.url));
    await new Promise((r) => setTimeout(r, 10));
    inFlight--;
    return outcome({ outcome: 'rate_limited', reason: 'http_429', accepted: false });
  };
  const c1 = await runRetryCycle(mk(retrieve));
  check(peak >= 1 && peak <= 2 && c1.lanes.length === 5, 'the configured lane limit is an upper bound, and every lane is reached');
  // A tiny budget: the clock jumps past it after the first lane, so the cycle stops starting lanes.
  await db.exec('UPDATE retrieval_retries SET next_retry_at = ?', [iso(T0)]);
  await setSetting('retrieval_retry_max_parallel_lanes', '1');
  await setSetting('retrieval_retry_cycle_budget_minutes', '1');
  clock = T0 + 10 * 60_000;
  served.length = 0;
  const c2 = await runRetryCycle(mk(async (req) => { clock += 2 * 60_000; return retrieve(req); }));
  check(c2.lanes.length < 5 && c2.lanes.length >= 1, 'a cycle stops starting lanes when its time budget is spent');
  const firstRound = [...served];
  await db.exec('UPDATE retrieval_retries SET next_retry_at = ?', [iso(clock)]);
  served.length = 0;
  await runRetryCycle(mk(async (req) => { clock += 2 * 60_000; return retrieve(req); }));
  check(served.length > 0 && !firstRound.includes(served[0]), 'the next cycle starts with the lanes that were not served (rotation)');

  console.log('\nEvery outcome lands in its destination');
  await db.exec('DELETE FROM retrieval_retries');
  await setSetting('retrieval_retry_max_parallel_lanes', '8');
  await setSetting('retrieval_retry_cycle_budget_minutes', '10');
  clock = Date.now() + 60_000; // the door stamps records with the wall clock
  const cases = {
    verified: outcome({ outcome: 'verified', reason: 'title_match', page: { structured: true, titles: ['x'], textLength: 400, descriptionLength: 400, text: 'A real job description.', descriptionSource: 'json-ld', description: 'A real job description.', company: 'Acme' } as never }),
    rate: outcome({ outcome: 'rate_limited', reason: 'http_429', accepted: false }),
    mismatch: outcome({ outcome: 'mismatch', reason: 'title_contradiction', accepted: false, guard: { evidence: { why: 'title' } } as never }),
    unverifiable: outcome({ outcome: 'unverifiable', reason: 'stored_title_unusable', accepted: false }),
    expired: outcome({ outcome: 'listing_or_expired', reason: 'expired_redirect', accepted: false }),
  };
  const byKey: Record<string, number> = {};
  const byLane: Record<string, string> = {};
  for (const key of Object.keys(cases)) {
    const host = `${key}.example.com`;
    const id = await add(host);
    byKey[key] = id;
    byLane[host] = key;
  }
  const inboxBeforeAttempt = await inbox();
  check(Object.values(byKey).every((id) => !inboxBeforeAttempt.includes(id)), 'before the attempt none of them is in the Inbox');
  await runRetryCycle(mk(async (req) => cases[byLane[providerLaneKey(req.posting.url)] as keyof typeof cases]));
  check((await getRetry(db, byKey.verified)) === null && (await inbox()).includes(byKey.verified), 'verified: the record is gone and the posting is in the Inbox');
  const rate = (await getRetry(db, byKey.rate))!;
  check(rate.status === 'throttled' && rate.failureClass === 'rate_limited' && !(await inbox()).includes(byKey.rate), 'temporary failure (429): throttled, held in Rate Limit, out of the Inbox');
  check((await getRetry(db, byKey.mismatch))!.status === 'mismatch' && !(await inbox()).includes(byKey.mismatch), 'mismatch: visible in MISMATCH, out of the Inbox');
  check((await getRetry(db, byKey.unverifiable))!.status === 'pending' && !(await inbox()).includes(byKey.unverifiable), 'Task #892: an unverifiable result is not terminal: it stays pending for the next paced attempt, out of the Inbox');
  check((await getRetry(db, byKey.expired))!.status === 'expired' && !(await inbox()).includes(byKey.expired), 'expired: recorded for expired_action, out of the Inbox');
  await registerUnverifiedPostings(db, { now: iso(clock) });
  check((await getRetry(db, byKey.verified)) === null, 'a verified posting never re-enters the door');


  console.log('\nA cycle under stale rules stops');
  await db.exec('DELETE FROM retrieval_retries');
  const stale: number[] = [];
  for (const host of ['s1.example.com', 's2.example.com']) { const id = await add(host); await db.exec('DELETE FROM retrieval_retries WHERE posting_id = ?', [id]); await registerRetry(db, { postingId: id, provider: host, failureClass: 'not_fetched', reason: 'new_posting', now: iso(Date.now()) }); stale.push(id); }
  let asked = 0;
  const calls2: string[] = [];
  const cyc = await runRetryCycle({ ...mk(async (req) => { calls2.push(req.posting.url); return outcome({ outcome: 'rate_limited', reason: 'http_429', accepted: false }); }), shouldStop: async () => { asked++; return true; } });
  check(asked > 0 && calls2.length === 0 && cyc.attempted === 0, 'a cycle told that its rules are stale starts no item');
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
