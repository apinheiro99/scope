// tests/expired-recheck.test.ts — Task #664 (Epic #608): Expired rows at certainty 60/80 are rechecked in the background.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { registerRetry } from '../src/retrieval-retry-store.ts';
import { decideRecheck, listRecheckCandidates, runExpiredRecheckCycle } from '../src/expired-recheck.ts';
import { listRetrievalQueueAsync, getRetrievalQueueSummaryAsync, listExpiredRechecksAsync } from '../src/lib/read/retrieval-queue.ts';
import type { LadderOutcome } from '../src/retrieval-ladder.ts';
const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const o = (outcome: string, reason: string, accepted = false, extra: Record<string, unknown> = {}) => ({ outcome, reason, accepted, stage: 'http', retrievalUrl: '', attempts: [], ...extra }) as unknown as LadderOutcome;
console.log('\nverdicts');
check(decideRecheck(o('listing_or_expired', 'expired_text')).kind === 'confirmed', 'proven expired text confirms');
check(decideRecheck(o('unavailable', 'http_404')).kind === 'confirmed', 'HTTP 404 confirms');
check(decideRecheck(o('verified', 'title_match', true)).kind === 'contradicted' && decideRecheck(o('mismatch', 'other_job_id')).kind === 'contradicted', 'a live page or a mismatch contradicts');
for (const [oc, r] of [['rate_limited', 'http_429'], ['blocked', 'login_wall'], ['blocked', 'http_403'], ['unverifiable', 'bot_wall'], ['unavailable', 'request_failed'], ['listing_or_expired', 'listing_page']] as const) {
    check(decideRecheck(o(oc, r)).kind === 'inconclusive', `${oc}/${r} never moves certainty`);
}
const dir = mkdtempSync(join(tmpdir(), 'scope-recheck-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
try {
    const path = join(dir, 'r.db');
    const db = new DbDriver(path);
    await db.exec("UPDATE runtime_settings SET value = '0' WHERE key = 'provider_onboarding_gate_enabled'");
    const T0 = Date.parse('2026-10-15T12:00:00.000Z');
    let clock = T0;
    const mk = async (n: number, host: string, attempts: number, reason = 'expired_text', http: number | null = 200) => {
        const r = await enrichPosting(db, { origin: 'ats', url: `https://${host}/jobs/${n}`, provider: 'x', company: 'Acme', title: `Role ${n}`, snapshot: snap });
        await registerRetry(db, { postingId: r.postingId!, provider: host, failureClass: 'not_fetched', now: new Date(T0 - 48 * 3600000).toISOString() });
        await db.exec("UPDATE retrieval_retries SET status = 'expired', next_retry_at = NULL, reason = ?, http_status = ?, attempt_count = ?, recheck_count = ?, failure_class = 'listing_or_expired', updated_at = ? WHERE posting_id = ?", [reason, http, attempts, attempts, new Date(T0 - 48 * 3600000).toISOString(), r.postingId]);
        await db.exec("UPDATE postings SET queue_state = 'expired' WHERE id = ?", [r.postingId]);
        return r.postingId!;
    };
    const a = await mk(1, 'a.example.org', 1); // 60
    const b = await mk(2, 'a2.example.org', 2); // 80 (its own lane: a lane's second item in one cycle is Waiting now, Task #773)
    const c = await mk(3, 'b.example.org', 3); // 95: not a candidate
    const d = await mk(4, 'b.example.org', 1, 'http_404', 404); // 100: not a candidate
    const e = await mk(5, 'c.example.org', 1); // 60, contradicted
    const f = await mk(6, 'd.example.org', 1); // 60, rate limited
    const cands = await listRecheckCandidates(db, { now: new Date(T0).toISOString(), intervalHours: 24 });
    check(JSON.stringify(cands.map((x) => x.postingId).sort()) === JSON.stringify([a, b, e, f].sort()), 'only expired rows below 95 on page text are candidates (95 and 404/410 are not)');
    const calls: string[] = [];
    const answers = new Map<string, LadderOutcome>([
        ['/jobs/1', o('listing_or_expired', 'expired_text')], ['/jobs/2', o('listing_or_expired', 'expired_text')],
        ['/jobs/5', o('verified', 'title_match', true)], ['/jobs/6', o('rate_limited', 'http_429', false, { retryAfterSeconds: 600 })],
    ]);
    const deps = () => ({
        db, now: () => new Date(clock), log: () => { },
        retrieve: async (req: {
            posting: {
                url: string;
            };
        }) => { calls.push(req.posting.url); return answers.get(new URL(req.posting.url).pathname)!; },
    });
    const s1 = await runExpiredRecheckCycle(deps());
    check(s1.candidates === 4 && s1.confirmed === 2 && s1.contradicted === 1 && s1.inconclusive === 1, 'cycle: 2 confirmed, 1 contradicted, 1 inconclusive');
    const rt = async (id: number) => (await db.query<{
        recheck_count: number;
        status: string;
        recheck_next_at: string | null;
    }>('SELECT recheck_count, status, recheck_next_at FROM retrieval_retries WHERE posting_id = ?', [id]))[0];
    check((await rt(a)).recheck_count === 2 && (await rt(b)).recheck_count === 3, 'consistent evidence advances the read count (60 -> 80, 80 -> 95)');
    check((await rt(f)).recheck_count === 1 && (await rt(f)).status === 'expired', 'a 429 leaves certainty untouched');
    check(Date.parse((await rt(f)).recheck_next_at!) > clock, 'a 429 defers only that posting via recheck_next_at');
    const posting5 = (await db.query<{
        queue_state: string;
        onboarding_hold: string | null;
    }>('SELECT queue_state, onboarding_hold FROM postings WHERE id = ?', [e]))[0];
    check((await rt(e)) === undefined && posting5.queue_state === 'pending' && posting5.onboarding_hold === 'expired_misjudged', 'a live page sends the posting back to onboarding, held, and resolves the retry row');
    check(calls.length === 4, 'one ladder call per candidate');
    const raw = new DbDriver(path);
    void raw;
    const hist = await listExpiredRechecksAsync(raw, a);
    check(hist.length === 1 && hist[0].outcome === 'confirmed' && hist[0].certaintyBefore === 60 && hist[0].certaintyAfter === 80, 'history keeps outcome and certainty before/after');
    check((await listExpiredRechecksAsync(raw, e))[0].outcome === 'contradicted', 'history records the contradiction after the retry row is gone');
    const item = (await listRetrievalQueueAsync(raw, 'expired')).items.find((i) => i.postingId === a)!;
    check(item.certainty === 80 && item.recheckNextAt !== null && item.recheckCount === 1 && item.recheckLastAt !== null, 'the Expired view exposes next recheck, last recheck and count');
    check((await listRetrievalQueueAsync(raw, 'expired')).items.find((i) => i.postingId === b)!.recheckNextAt === null, 'a row that reached 95 has no further recheck scheduled');
    const sum = await getRetrievalQueueSummaryAsync(raw, new Date(clock));
    check(sum.expiredRecheck.candidates === 2 && sum.expiredRecheck.due === 0 && sum.expiredRecheck.nextRecheckAt !== null && sum.expiredRecheck.intervalHours === 24, 'the summary exposes the recheck queue (candidates, due, next)');
    await raw.close();
    console.log('\nbackoff and lane fairness');
    calls.length = 0;
    const s2 = await runExpiredRecheckCycle(deps());
    check(s2.candidates === 0 && calls.length === 0, 'nothing is rechecked again before its interval and cooldown');
    clock = T0 + 25 * 3600000;
        const s3 = await runExpiredRecheckCycle(deps());
    check(s3.candidates === 2 && calls.some((u) => u.endsWith('/jobs/1')), 'after the interval the remaining sub-95 rows are due again');
    check((await rt(a)).recheck_count === 3, 'third consistent read reaches 95 (then it stops being a candidate)');
    void c;
    void d;
    console.log('\nbatch is bounded per lane');
    await db.exec("UPDATE runtime_settings SET value = '1' WHERE key = 'retrieval_retry_expired_recheck_batch'");
    const g1 = await mk(7, 'e.example.org', 1);
    const g2 = await mk(8, 'e.example.org', 1);
    void g1;
    void g2;
    clock += 30 * 3600000;
    const lim = await listRecheckCandidates(db, { now: new Date(clock).toISOString(), intervalHours: 24, perLane: 1 });
    check(lim.filter((x) => x.provider === 'e.example.org').length === 1, 'a lane takes at most the configured batch');
    await db.close();
}
finally {
    rmSync(dir, { recursive: true, force: true });
}
