import { pgStmt } from "./support/pg-test-sql.ts";
// tests/retrieval-throttled-semantics.test.ts — Taiga SCOPE Story #613 / Tasks #641-#643 (Epic #608): throttled items,
// adaptive lane pacing, board-fair scheduling and canonical telemetry. Injected clock, jitter and ladder; throw-away DB.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { getRetry, registerRetry, resolveRetry } from '../src/retrieval-retry-store.ts';
import { runRetryCycle, type RetryWorkerDeps } from '../src/retrieval-retry-worker.ts';
import { fairSelect, jitteredSeconds } from '../src/retrieval-fairness.ts';
import { readProviderRetryCapacity } from '../src/provider-retry-capacity.ts';
import type { LadderOutcome } from '../src/retrieval-ladder.ts';
const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-throttled-sem-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const T0 = Date.parse('2026-10-14T12:00:00.000Z');
const MIN = 60000;
const page = { structured: true, titles: ['x'], textLength: 400, descriptionLength: 400, text: 'A real description of the job.', company: 'Acme' };
const limited = (): LadderOutcome => ({ accepted: false, stage: 'http', retrievalUrl: 'u', attempts: [], outcome: 'rate_limited', reason: 'http_429' } as LadderOutcome);
const ok = (): LadderOutcome => ({ accepted: true, stage: 'http', retrievalUrl: 'u', attempts: [], outcome: 'verified', reason: 'title_match', page } as LadderOutcome);
try {
    console.log('\npure rules');
    check(jitteredSeconds(100, 0, () => 0.9) === 100 && jitteredSeconds(100, 20, () => 0.5) === 100 && jitteredSeconds(100, 20, () => 0) === 80 && jitteredSeconds(100, 20, () => 0.999) >= 119, 'jitter is +-percent around the base and 0 means none');
    const picked = fairSelect([...Array(6).keys()].map((i) => ({ b: 'a', i })).concat([{ b: 'b', i: 100 }, { b: 'b', i: 101 }]), 4, 1, (x) => x.b);
    check(picked.map((x) => x.b).join('') === 'abab', 'round-robin across boards, one at a time with cap 1');
    const capped = fairSelect([...Array(6).keys()].map((i) => ({ b: 'a', i })).concat([{ b: 'b', i: 100 }]), 5, 2, (x) => x.b);
    check(capped.map((x) => x.b).join('') === 'aabaa', 'a board takes at most `cap` consecutive items per round');
    let db = new DbDriver(join(dir, 't.db'));
    await db.exec("UPDATE runtime_settings SET value = '0' WHERE key = 'provider_onboarding_gate_enabled'");
    let clock = T0;
    const setting = (k: string, v: string) => db.exec('UPDATE runtime_settings SET value = ? WHERE key = ?', [v, k]);
    const add = async (url: string, n: number) => {
        const r = await enrichPosting(db, { origin: 'ats', url, provider: 'greenhouse-api', company: 'Acme', title: `Engineer ${n}`, snapshot: snap });
        await resolveRetry(db, r.postingId!);
        return r.postingId!;
    };
    const reg = (id: number, provider: string) => registerRetry(db, { postingId: id, provider, failureClass: 'not_fetched', now: new Date(clock).toISOString() });
    const mk = (retrieve: RetryWorkerDeps['retrieve'], extra: Partial<RetryWorkerDeps> = {}): RetryWorkerDeps => ({ db, now: () => new Date(clock), retrieve, log: () => undefined, random: () => 0.5, ...extra });
    console.log('\na 429 is throttled, never exhausted, and backs off exponentially');
    const host = 'jobs.example.org';
    const a = await add(`https://${host}/1`, 1);
    await reg(a, host);
    await setting('retrieval_retry_max_attempts', '3');
    await setting('retrieval_retry_horizon_hours', '1');
    const waits: number[] = [];
    for (let i = 0; i < 9; i++) {
                await runRetryCycle(mk(async () => limited()));
        const r = (await getRetry(db, a))!;
        waits.push(Math.round((Date.parse(r.nextRetryAt!) - clock) / MIN));
        clock = Date.parse(r.nextRetryAt!);
    }
    const rec = (await getRetry(db, a))!;
    check(rec.status === 'throttled' && !rec.retryExhausted && rec.attemptCount === 9, 'after 9 attempts (max 3, horizon 1 h) the item is still throttled, never exhausted');
    check(waits.join() === '1,2,5,10,20,40,60,120,120', 'backoff follows the configured steps with the cap (no jitter at 0.5)');
    check((await db.query('SELECT 1 FROM postings WHERE id = ?', [a])).length === 1, 'the posting is untouched');
    console.log('\njitter spreads the retry time');
        await db.exec("UPDATE retrieval_retries SET attempt_count = 0, retry_exhausted = FALSE, next_retry_at = ?", [new Date(clock).toISOString()]);
    await runRetryCycle(mk(async () => limited(), { random: () => 0 }));
    const lo = Date.parse((await getRetry(db, a))!.nextRetryAt!) - clock;
        await db.exec("UPDATE retrieval_retries SET attempt_count = 0, retry_exhausted = FALSE, next_retry_at = ?", [new Date(clock).toISOString()]);
    await runRetryCycle(mk(async () => limited(), { random: () => 0.999 }));
    const hi = Date.parse((await getRetry(db, a))!.nextRetryAt!) - clock;
    check(lo === 48000 && hi > 71000 && hi <= 72000, 'a 1-minute step is spread to 48 s .. 72 s by the 20% jitter');
    console.log('\na throttled Retry item does not block an eligible sibling in its provider');
    const b = await add(`https://${host}/2`, 2);
    const c = await add(`https://${host}/3`, 3);
    await db.exec('DELETE FROM retrieval_retries');
    await db.exec('DELETE FROM provider_retry_capacity');
        for (const id of [b, c]) await reg(id, host);
    const first = await runRetryCycle(mk(async (req) => req.posting.url.endsWith('/2') ? limited() : ok(), { capacityLimit: 6 }));
    const rb = (await getRetry(db, b))!;
    check(first.lanes[0].attempted === 2 && rb.status === 'throttled' && (await getRetry(db, c)) === null,
      'the 429 is posting-scoped: its sibling completes in the same cycle; no lane timing shadow exists');
    clock = Date.parse(rb.nextRetryAt!);
    const second = await runRetryCycle(mk(async () => ok(), { capacityLimit: 6 }));
    check(second.lanes[0].verified === 1 && (await getRetry(db, b)) === null, 'the throttled posting re-enters only at its own next_retry_at and then resolves');
    console.log('\nboards share a lane fairly');
    await db.exec('DELETE FROM retrieval_retries');
        await setting('retrieval_retry_batch_size', '4');
    await setting('retrieval_retry_board_run_cap', '1');
    const big: number[] = [];
    for (let n = 1; n <= 12; n++)
        big.push(await add(`https://boards.greenhouse.io/bigco/jobs/${n}`, n));
    const small = [await add('https://boards.greenhouse.io/smallco/jobs/1', 1), await add('https://boards.greenhouse.io/smallco/jobs/2', 2)];
    for (const id of [...big, ...small])
        await reg(id, 'boards.greenhouse.io');
    const served: string[] = [];
    await runRetryCycle(mk(async (req) => { served.push(req.posting.url.split('/')[3]); return ok(); }));
    check(served.length === 4 && served.filter((s) => s === 'smallco').length === 2, 'a 12-item board cannot monopolise a 4-item batch: both small-board items are served in the first cycle');
    console.log('\nDelayed Retry learns provider capacity with +1 probes and 429 rollback');
    await db.exec('DELETE FROM retrieval_retries');
    await db.exec('DELETE FROM provider_retry_capacity');
        const p1 = await add(`https://${host}/p1`, 91);
    await reg(p1, host);
    await runRetryCycle(mk(async () => ok(), { capacityLimit: 6 }));
    let cap = await readProviderRetryCapacity(db, host, 6, new Date(clock).toISOString());
    check(cap.lastKnownGood === 2 && cap.probeConcurrency === 3, 'a clean probe promotes 2 as known-good and opens exactly the +1 probe at 3');
    const p2 = await add(`https://${host}/p2`, 92);
    await reg(p2, host);
    await runRetryCycle(mk(async () => limited(), { capacityLimit: 6 }));
    cap = await readProviderRetryCapacity(db, host, 6, new Date(clock).toISOString());
    check(cap.lastKnownGood === 2 && cap.probeConcurrency === 2 && cap.lastThrottleAt !== null, 'a 429 at the probe rolls Retry capacity back to last-known-good without lane cooldown');

    console.log('\ncanonical Retry telemetry is posting state + provider capacity, not legacy lane pacing');
    await db.exec('DELETE FROM retrieval_retries');
    await db.exec('DELETE FROM provider_retry_capacity');
        const t1 = await add(`https://${host}/t1`, 71);
    const t2 = await add(`https://${host}/t2`, 72);
    const t3 = await add(`https://${host}/t3`, 73);
    for (const id of [t1, t2, t3]) await reg(id, host);
    await runRetryCycle(mk(async () => limited(), { capacityLimit: 6 }));
    const raw = new DbDriver(join(dir, 't.db'));
    const nowIso = new Date(clock).toISOString();
    const cnt = async (cond: string) => Number((await pgStmt(raw, `SELECT COUNT(*) AS n FROM retrieval_retries WHERE provider = ? AND ${cond}`).get(host))?.n ?? 0);
    const throttled = await cnt("status = 'throttled'");
    const ready = Number((await pgStmt(raw, "SELECT COUNT(*) AS n FROM retrieval_retries WHERE provider = ? AND status IN ('pending','throttled') AND next_retry_at <= ?").get(host, nowIso))?.n ?? 0);
    const capacity = await readProviderRetryCapacity(raw, host, 6, nowIso);
    check(throttled === 2 && ready === 1 && capacity.lastKnownGood === 1 && capacity.probeConcurrency === 1 && capacity.lastThrottleAt !== null,
      'two probe requests may throttle while the third due posting remains ready; provider capacity rolls back; no lane-wide hold exists');
    const nextAt = (await pgStmt(raw, "SELECT MIN(next_retry_at) AS t FROM retrieval_retries WHERE provider = ? AND status IN ('pending','throttled')").get(host) as { t: string | null } | undefined)?.t ?? null;
    check(nextAt !== null && nextAt >= nowIso, 'next eligible time is persisted per posting');
    await raw.close();
    await db.close();
}
finally {
    rmSync(dir, { recursive: true, force: true });
}
