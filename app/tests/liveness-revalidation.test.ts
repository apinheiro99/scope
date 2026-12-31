// tests/liveness-revalidation.test.ts — Task #665 (Epic #608): verified postings are revalidated periodically through the same ladder.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { recordLivenessEvent } from '../src/liveness-store.ts';
import { expiredCertainty } from '../src/expired-certainty.ts';
import { decideRevalidation, ensureRevalidationRows, listRevalidationCandidates, runRevalidationCycle } from '../src/liveness-revalidation.ts';
import { runExpiredRecheckCycle } from '../src/expired-recheck.ts';
import { getRetrievalQueueSummaryAsync, getPostingRevalidationAsync } from '../src/lib/read/retrieval-queue.ts';
import type { LadderOutcome } from '../src/retrieval-ladder.ts';
const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const o = (outcome: string, reason: string, accepted = false, extra: Record<string, unknown> = {}) => ({ outcome, reason, accepted, stage: 'http', retrievalUrl: '', attempts: [], evidence: { rung: 'x' }, ...extra }) as unknown as LadderOutcome;
console.log('\nverdicts');
check(decideRevalidation(o('verified', 'title_match', true)).kind === 'live', 'an accepted page is live');
check(decideRevalidation(o('mismatch', 'other_job_id')).kind === 'mismatch', 'a mismatch is a divergence');
check(decideRevalidation(o('listing_or_expired', 'expired_text')).kind === 'expiry' && decideRevalidation(o('unavailable', 'http_410')).kind === 'expiry', 'proven expiry reads count');
for (const [oc, r] of [['rate_limited', 'http_429'], ['blocked', 'login_wall'], ['blocked', 'http_403'], ['unverifiable', 'bot_wall'], ['unavailable', 'request_failed'], ['listing_or_expired', 'listing_page']] as const) {
    check(decideRevalidation(o(oc, r)).kind === 'inconclusive', `${oc}/${r} is neither expiry nor verification`);
}
const dir = mkdtempSync(join(tmpdir(), 'scope-reval-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
try {
    const path = join(dir, 'r.db');
    const db = new DbDriver(path);
    await db.exec("UPDATE runtime_settings SET value = '0' WHERE key = 'provider_onboarding_gate_enabled'");
    const T0 = Date.parse('2026-10-15T12:00:00.000Z');
    let clock = T0;
    const verifiedAt = new Date(T0 - 80 * 3600000).toISOString(); // older than the 72 h interval: due
    const mk = async (n: number, host: string, opts: {
        verified?: boolean;
        hold?: boolean;
        state?: string;
    } = {}) => {
        const r = await enrichPosting(db, { origin: 'ats', url: `https://${host}/jobs/${n}`, provider: 'x', company: 'Acme', title: `Role ${n}`, snapshot: snap });
        const id = r.postingId!;
        if (opts.verified !== false) {
            await recordLivenessEvent(db, { postingId: id, result: 'active', code: 'retrieval_verified', reason: 'title_match' });
            await db.exec('UPDATE job_liveness SET checked_at = ? WHERE posting_id = ?', [verifiedAt, id]);
            await db.exec('DELETE FROM retrieval_retries WHERE posting_id = ?', [id]); // verification resolves the retry row
        }
        if (opts.hold)
            await db.exec("UPDATE postings SET onboarding_hold = 'x' WHERE id = ?", [id]);
        if (opts.state)
            await db.exec('UPDATE postings SET queue_state = ? WHERE id = ?', [opts.state, id]);
        return id;
    };
    const live = await mk(1, 'a.example.org');
    const gone = await mk(2, 'a2.example.org'); // its own lane: a lane's second item in one cycle is Waiting now (Task #773)
    const other = await mk(3, 'b.example.org');
    const limited = await mk(4, 'c.example.org');
    const fresh = await mk(5, 'd.example.org');
    await db.exec("UPDATE job_liveness SET checked_at = ? WHERE posting_id = ?", [new Date(T0 - 3600000).toISOString(), fresh]);
    const unverified = await mk(6, 'e.example.org', { verified: false });
    const held = await mk(7, 'e.example.org', { hold: true });
    const processed = await mk(8, 'e.example.org', { state: 'processed' });
    const cands = await listRevalidationCandidates(db, { now: new Date(T0).toISOString(), intervalHours: 72 });
    check(JSON.stringify(cands.map((x) => x.postingId).sort()) === JSON.stringify([live, gone, other, limited].sort()), 'candidates are exactly the verified, pending, not-held postings whose interval has passed');
    void unverified;
    void held;
    void processed;
    const calls: string[] = [];
    const answers = new Map<string, LadderOutcome>([
        ['/jobs/1', o('verified', 'title_match', true)], ['/jobs/2', o('listing_or_expired', 'expired_text')],
        ['/jobs/3', o('mismatch', 'other_job_id')], ['/jobs/4', o('rate_limited', 'http_429', false, { retryAfterSeconds: 600 })],
    ]);
    const deps = () => ({
        db, now: () => new Date(clock), log: () => { },
        retrieve: async (req: {
            posting: {
                url: string;
            };
        }) => { calls.push(req.posting.url); return answers.get(new URL(req.posting.url).pathname)!; },
    });
    const s1 = await runRevalidationCycle(deps());
    check(s1.candidates === 4 && s1.live === 1 && s1.expiryReads === 1 && s1.mismatch === 1 && s1.inconclusive === 1, 'cycle: live, one expiry read, mismatch, inconclusive');
    const st = async (id: number) => (await db.query<{
        queue_state: string;
        onboarding_hold: string | null;
    }>('SELECT queue_state, onboarding_hold FROM postings WHERE id = ?', [id]))[0];
    const sch = async (id: number) => (await db.query<{
        next_liveness_check: string;
        expiry_reads: number;
        last_outcome: string;
    }>('SELECT * FROM posting_revalidation WHERE posting_id = ?', [id]))[0];
    check((await sch(live)).last_outcome === 'live' && Date.parse((await sch(live)).next_liveness_check) === clock + 72 * 3600000, 'a live page reschedules one interval ahead');
    check((await st(live)).queue_state === 'pending' && (await db.query<{
        code: string;
    }>('SELECT code FROM job_liveness WHERE posting_id = ?', [live]))[0].code === 'revalidation_live', 'a live page stays pending with a fresh liveness event');
    check((await st(gone)).queue_state === 'pending' && (await sch(gone)).expiry_reads === 1, 'one proven expiry read does not expire the posting');
    const holdRow = await st(other);
    check(holdRow.onboarding_hold === 'revalidation_mismatch' && holdRow.queue_state === 'pending' && (await sch(other)) === undefined, 'a mismatch holds the posting for onboarding and drops the schedule');
    check(Date.parse((await sch(limited)).next_liveness_check) > clock, 'a 429 defers only that posting via next_liveness_check');
    check((await st(limited)).queue_state === 'pending' && (await sch(limited)).expiry_reads === 0, 'a 429 is neither expiry nor verification');
    check(calls.length === 4, 'one ladder call per candidate');
    console.log('\nconsistent proven expiry enters the Expired flow');
    calls.length = 0;
    const s2 = await runRevalidationCycle(deps());
    check(s2.candidates === 0 && calls.length === 0, 'nothing is checked again before its interval');
    clock = T0 + 25 * 3600000; // past the confirmation spacing (24 h), before the 72 h interval of the live one
        const s3 = await runRevalidationCycle(deps());
    check(s3.expired === 1 && calls.length >= 1 && calls.every((u) => u.endsWith('/jobs/2') || u.endsWith('/jobs/4')), 'second consistent read expires the posting');
    const retry = (await db.query<{
        status: string;
        recheck_count: number;
        reason: string;
        failure_class: string;
    }>('SELECT status, recheck_count, reason, failure_class FROM retrieval_retries WHERE posting_id = ?', [gone]))[0];
    check(retry.status === 'expired' && retry.recheck_count === 2 && (await st(gone)).queue_state === 'expired', 'the posting is in the existing Expired flow (retry row + queue_state)');
    check(expiredCertainty({ httpStatus: null, reason: retry.reason, failureClass: retry.failure_class, attemptCount: retry.recheck_count }).certainty === 80, 'its certainty is the normal 80 (two consistent reads)');
    check((await sch(gone)) === undefined, 'its revalidation schedule is closed');
    // the Expired recheck lane picks it up with no change on its side (due after its own interval)
    clock += 25 * 3600000;
        const rc = await runExpiredRecheckCycle({ ...deps(), retrieve: async () => o('listing_or_expired', 'expired_text') });
    check(rc.candidates >= 1 && rc.confirmed >= 1, 'the Expired recheck lane takes over the posting');
    const raw = new DbDriver(path);
    void raw;
    const h = await getPostingRevalidationAsync(raw, gone);
    check(h.history.map((x) => x.outcome).join(',') === 'expired,expiry_read', 'history keeps each check (newest first)');
    const live2 = await getPostingRevalidationAsync(raw, live);
    check(live2.nextLivenessCheck !== null && live2.checkCount === 1 && live2.history[0].outcome === 'live', 'the schedule and last check are exposed per posting');
    const sum = await getRetrievalQueueSummaryAsync(raw, new Date(clock));
    check(sum.revalidation.intervalHours === 72 && sum.revalidation.eligible >= 1 && sum.revalidation.nextCheckAt !== null, 'the summary exposes the revalidation queue');
    await raw.close();
    console.log('\nbatch is bounded per lane');
    await db.exec("UPDATE runtime_settings SET value = '1' WHERE key = 'retrieval_retry_revalidation_batch'");
    await mk(11, 'z.example.org');
    await mk(12, 'z.example.org');
    clock += 100 * 3600000;
    const lim = await listRevalidationCandidates(db, { now: new Date(clock).toISOString(), intervalHours: 72, perLane: 1 });
    check(lim.filter((x) => x.provider.includes('z.example.org')).length === 1, 'a lane takes at most the configured batch');
    console.log('\nevery eligible posting has a persisted revalidation row');
    const gap = await mk(21, 'g.example.org');
    const noProof = await mk(22, 'g.example.org', { verified: false });
    await db.exec('DELETE FROM posting_revalidation WHERE posting_id IN (?, ?)', [gap, noProof]);
    const nowIso = new Date(clock).toISOString();
    const n = await ensureRevalidationRows(db, nowIso, 72);
    const rowOf = async (id: number) => (await db.query<{
        next_liveness_check: string;
    }>('SELECT next_liveness_check FROM posting_revalidation WHERE posting_id = ?', [id]))[0];
    check(n >= 2 && (await rowOf(gap)) !== undefined && (await rowOf(noProof))?.next_liveness_check === nowIso, 'gaps are backfilled; a posting with no proof is due now');
    check((await ensureRevalidationRows(db, nowIso, 72)) === 0, 'idempotent');
    check((await db.query('SELECT 1 FROM posting_revalidation WHERE posting_id = ?', [held])).length === 0, 'held postings get no row');
    await db.close();
}
finally {
    rmSync(dir, { recursive: true, force: true });
}
