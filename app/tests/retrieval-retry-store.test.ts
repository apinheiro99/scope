// tests/retrieval-retry-store.test.ts — Taiga SCOPE Story #495 / Task #496 (Issue #494, ADR-0062): the persistent retrieval
// retry queue contract, its PostgreSQL store and its configuration. Throw-away databases only.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { CURRENT_SCHEMA_VERSION } from '../src/db/seeds.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { countRetries, getRetry, listDue, listPendingProviders, recordAttempt, registerRetry, resolveRetry, retryNow, setCurrentMethod } from '../src/retrieval-retry-store.ts';
import { RETRY_CONFIG_SEED, RetryConfigError, nextIntervalSeconds, parseRetryPolicy, readRetryPolicy } from '../src/retrieval-retry-config.ts';
const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-retrieval-retry-'));
const snapshot = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const T0 = '2026-10-13T12:00:00.000Z';
const at = (min: number) => new Date(Date.parse(T0) + min * 60000).toISOString();
try {
    console.log('\nPostgreSQL retry contract');
    const db = new DbDriver(join(dir, 'r.db'));
    const v = await db.query<{
        v: number;
    }>('SELECT MAX(version) AS v FROM db_migrations');
    check(Number(v[0].v) === CURRENT_SCHEMA_VERSION, 'the canonical PostgreSQL schema version is registered');
    const cols = (await db.query<{
        name: string;
    }>("SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'retrieval_retries' ORDER BY ordinal_position")).map((c) => c.name);
    for (const c of ['posting_id', 'provider', 'status', 'failure_class', 'reason', 'http_status', 'attempt_count', 'first_attempt_at', 'last_attempt_at', 'next_retry_at', 'retry_exhausted', 'created_at', 'updated_at']) {
        check(cols.includes(c), `retrieval_retries has ${c}`);
    }
    check((await db.query("SELECT to_regclass('retrieval_provider_cooldowns') AS r"))[0].r == null, 'legacy provider cooldown table is retired');

    // Posting Enrichment registers a new posting at the door (Story #451); this suite tests the store on its own, so it clears that.
    const add = async (n: number) => {
        const r = await enrichPosting(db, { origin: 'ats', url: `https://boards.example.com/acme/${n}`, provider: 'greenhouse-api', company: 'Acme', title: `Engineer ${n}`, snapshot });
        await resolveRetry(db, r.postingId!);
        return r;
    };
    const p1 = (await add(1)).postingId!, p2 = (await add(2)).postingId!, p3 = (await add(3)).postingId!;
    console.log('\nRegister / upsert');
    check((await registerRetry(db, { postingId: p1, provider: 'linkedin.com', failureClass: 'rate_limited', httpStatus: 429, now: T0 })).created, 'registerRetry creates a pending record due at once');
    const first = (await getRetry(db, p1))!;
    check(first.status === 'pending' && first.attemptCount === 0 && first.nextRetryAt === T0 && first.firstAttemptAt === T0 && !first.retryExhausted, 'a new record is pending, due now, zero attempts');
    await recordAttempt(db, p1, { status: 'pending', failureClass: 'rate_limited', httpStatus: 429, nextRetryAt: at(5), now: at(1) });
    check(!(await registerRetry(db, { postingId: p1, provider: 'other.com', failureClass: 'blocked', now: at(2) })).created, 'a second register for the same posting is a no-op');
    const kept = (await getRetry(db, p1))!;
    check(kept.attemptCount === 1 && kept.provider === 'linkedin.com' && kept.nextRetryAt === at(5), 'the idempotent register never resets attempts, provider or schedule');
    check((await db.query('SELECT COUNT(*) AS n FROM retrieval_retries'))[0].n === 1, 'one active record per posting');
    console.log('\nDue ordering and lanes');
    await registerRetry(db, { postingId: p2, provider: 'linkedin.com', failureClass: 'rate_limited', httpStatus: 429, nextRetryAt: at(2), now: T0 });
    await registerRetry(db, { postingId: p3, provider: 'greenhouse.io', failureClass: 'unavailable', nextRetryAt: at(1), now: T0 });
    check((await listDue(db, { now: at(0) })).length === 0, 'nothing is due before its time');
    check((await listDue(db, { now: at(10) })).map((r) => r.postingId).join() === [p3, p2, p1].join(), 'due records come in global FIFO by next_retry_at (an earlier attempt is not an ordering key)');
    check((await listDue(db, { now: at(10), provider: 'linkedin.com' })).map((r) => r.postingId).join() === [p2, p1].join(), 'a lane is read on its own');
    check((await listDue(db, { now: at(10), limit: 1 })).length === 1, 'the batch limit applies');
    const lanes = await listPendingProviders(db);
    check(lanes.length === 2 && lanes.find((l) => l.provider === 'linkedin.com')!.pending === 2, 'pending providers are listed with their depth');
    console.log('\nTerminal states and exhaustion');
    let threw = false;
    try {
        await recordAttempt(db, p3, { status: 'pending', failureClass: 'unavailable', nextRetryAt: null, now: at(3) });
    }
    catch {
        threw = true;
    }
    check(threw, 'a pending record without next_retry_at is rejected by the table');
    await recordAttempt(db, p3, { status: 'unverifiable', failureClass: 'unavailable', reason: 'retries_exhausted', retryExhausted: true, now: at(3) });
    const ex = (await getRetry(db, p3))!;
    check(ex.status === 'unverifiable' && ex.retryExhausted && ex.nextRetryAt === null && ex.attemptCount === 1, 'exhaustion is a flag on an unverifiable record, with no schedule');
    check((await listDue(db, { now: at(999) })).every((r) => r.postingId !== p3), 'an exhausted record is never due');
    await recordAttempt(db, p2, { status: 'mismatch', failureClass: 'mismatch', reason: 'title_mismatch', evidence: { titleState: 'mismatch', found: 'Other' }, now: at(4) });
    const mm = (await getRetry(db, p2))!;
    check(mm.status === 'mismatch' && (mm.evidence as {
        found: string;
    }).found === 'Other', 'a mismatch keeps its evidence');
    const counts = await countRetries(db);
    check(counts.byStatus.pending === 1 && counts.byStatus.unverifiable === 1 && counts.byStatus.mismatch === 1 && counts.byStatus.expired === 0 && counts.retryExhausted === 1 && counts.rateLimited === 1, 'counters reconcile with the records');
    console.log('\nRetry now and resolve');
    const done = await retryNow(db, [p3, p2, 9999], at(20));
    check(done.sort().join() === [p2, p3].sort().join(), 'retry now re-queues pending, unverifiable and mismatch records (an unknown id is left alone)');
    const re = (await getRetry(db, p3))!;
    check(re.status === 'pending' && re.attemptCount === 0 && !re.retryExhausted && re.retryCycle === 2 && re.nextRetryAt === at(20), 'a manual retry opens a fresh window');
    check(await resolveRetry(db, p1) && !(await resolveRetry(db, p1)) && (await getRetry(db, p1)) === null, 'a verified retrieval removes its record (no verified state)');
    console.log('\nlive method checkpoint (Task #708)');
    check(cols.includes('current_method') && cols.includes('current_method_at'), 'retrieval_retries carries the live method columns');
    await setCurrentMethod(db, p3, 'firefox', at(21));
    const live = (await getRetry(db, p3))!;
    check(live.currentMethod === 'firefox' && live.currentMethodAt === at(21), 'the CURRENT method is checkpointed while the posting is in flight (free text: a future method needs no schema change)');
    await setCurrentMethod(db, p3, 'vision-future', at(22));
    check((await getRetry(db, p3))!.currentMethod === 'vision-future', 'any future method name is stored as is');
    await recordAttempt(db, p3, { status: 'pending', failureClass: 'unavailable', nextRetryAt: at(40), now: at(23) });
    const settled = (await getRetry(db, p3))!;
    check(settled.currentMethod === null && settled.currentMethodAt === null, 'settling the attempt clears the live method (no stale "running" stage at rest)');
    await db.close();
    const db2 = new DbDriver(join(dir, 'r.db'));
    console.log('\nDeleting a posting takes its record with it');
    const bare = (await db2.query<{
        id: number;
    }>("INSERT INTO postings (company_id, title, created_at, updated_at) VALUES (NULL, 'bare', ?, ?) RETURNING id", [T0, T0]))[0].id;
    await registerRetry(db2, { postingId: bare, provider: 'linkedin.com', failureClass: 'rate_limited', now: T0 });
    await db2.exec('DELETE FROM postings WHERE id = ?', [bare]);
    check((await getRetry(db2, bare)) === null && (await db2.query("SELECT conname FROM pg_constraint WHERE contype = 'f' AND connamespace = current_schema()::regnamespace AND NOT convalidated")).length === 0, 'a deleted posting cascades its retry record and leaves foreign keys clean');
    console.log('\nConfiguration');
    const policy = await readRetryPolicy(db2);
    const seed = Object.fromEntries(RETRY_CONFIG_SEED);
    check(policy.mismatchAction === 'delete' && !('expiredAction' in policy), 'defaults: mismatch_action delete; destructive expiry action is not part of retry policy');
    check(policy.backoffMinutes.join() === '1,2,5,10,20,40,60,120' && policy.maxIntervalMinutes === 120, 'defaults: the approved backoff and the 2 h cap');
    check(policy.browserHydrationMs === 5000, 'default browser fallback waits 5s so client-rendered terminal evidence can hydrate before the guard judges the page');
    await db2.exec('DELETE FROM runtime_settings WHERE key = ?', ['retrieval_retry_batch_size']);
    check((await readRetryPolicy(db2)).batchSize === Number(seed.retrieval_retry_batch_size), 'a missing row is repaired by the seed, not by an in-code default');
    check(((): boolean => { try {
        parseRetryPolicy({ ...seed, retrieval_retry_backoff_minutes: '1,x' });
        return false;
    }
    catch (e) {
        return e instanceof RetryConfigError;
    } })(), 'a malformed backoff list is rejected');
    const p = parseRetryPolicy(seed);
    const secs = (n: number, ra?: number | null) => nextIntervalSeconds(p, n, ra);
    check([1, 2, 3, 4, 5, 6, 7, 8].map((n) => secs(n) / 60).join() === '1,2,5,10,20,40,60,120', 'backoff follows the configured steps');
    check(secs(30) === 7200 && secs(1, 90000) === 7200, 'the interval never exceeds the configured cap, Retry-After included');
    check(secs(1, 300) === 300 && secs(6, 30) === 30, 'Retry-After beats the progressive step');
    await db2.close();
}
finally {
    rmSync(dir, { recursive: true, force: true });
}
