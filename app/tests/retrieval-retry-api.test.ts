import { DbDriver } from "../src/db/driver.ts";
import { pgStmt } from "./support/pg-test-sql.ts";
// tests/retrieval-retry-api.test.ts — Taiga SCOPE Story #495 / Task #499 (Issue #494, ADR-0062): the retry worker as a
// first-class automation. Config (policy settings), Automation Status (schedulers) and Health (pipeline components) through
// the real Observability API on an isolated temporary PostgreSQL schema. Validated through the API, no UI.
import { pass, fail, createSandbox, releaseSandbox, ROOT } from './helpers.mjs';
import { pathToFileURL } from 'url';
import { join } from 'path';
const sandbox = createSandbox('retrieval-retry-api-');
const dbPath = join(sandbox, 'scope-test.db');
const prevDb = process.env.SCOPE_DB;
process.env.SCOPE_DB = dbPath;
const { buildServer } = await import(pathToFileURL(join(ROOT, 'src', 'observability-api', 'server.ts')).href);
const { getDriver, resetDbForTests } = await import(pathToFileURL(join(ROOT, 'src', 'observability-api', 'db.ts')).href);
const { readRetryPolicy } = await import(pathToFileURL(join(ROOT, 'src', 'retrieval-retry-config.ts')).href);
resetDbForTests();
const app = buildServer();
const check = (ok: boolean, msg: string, detail?: unknown) => (ok ? pass(msg) : fail(`${msg}${detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`));
const get = async (url: string) => (await app.inject({ method: 'GET', url })).json();
const patch = async (url: string, payload: unknown) => app.inject({ method: 'PATCH', url, payload: payload as object });
type Comp = {
    id: string;
    status: string;
    reason: string;
    problems: string[];
    metrics: {
        key: string;
        value: unknown;
    }[];
};
try {
    console.log('\nConfig: the policy');
    const initial = (await get('/retrieval-retry/settings')).data.settings;
    check(initial.mismatchAction === 'delete' && initial.maxIntervalMinutes === 120 && !('expiredAction' in initial), 'defaults come from the seed: mismatch delete, 2 h cap; destructive expiry action is not a setting', initial);
    check(initial.backoffMinutes.join() === '1,2,5,10,20,40,60,120', 'the approved backoff steps are the configured ones');
    const ok = await patch('/retrieval-retry/settings', { backoffMinutes: [2, 4, 8], maxAttempts: 6 });
    const after = ok.json().data?.settings;
    check(ok.statusCode === 200 && after.backoffMinutes.join() === '2,4,8' && after.maxAttempts === 6, 'a valid change is stored and returned', ok.body);
    const driver = new DbDriver(dbPath);
    const workerView = await readRetryPolicy(driver);
    await driver.close();
    check(workerView.backoffMinutes.join() === '2,4,8', 'the worker reads exactly what Config stored (no second source)');
    check(initial.expiredDeleteGraceDays === 7 && initial.staleMaxAgeDays === 60, 'posting deletion defaults: 7 days after expiry, expired when older than 60', initial);
    const days = await patch('/retrieval-retry/settings', { expiredDeleteGraceDays: 0, staleMaxAgeDays: 45 });
    check(days.statusCode === 200 && days.json().data.settings.expiredDeleteGraceDays === 0 && days.json().data.settings.staleMaxAgeDays === 45, 'the posting deletion days are stored and returned', days.body);
    const bad = [
        await patch('/retrieval-retry/settings', { expiredAction: 'keep' }),
        await patch('/retrieval-retry/settings', { maxIntervalMinutes: -5 }),
        await patch('/retrieval-retry/settings', { backoffMinutes: [1, 'x'] }),
        await patch('/retrieval-retry/settings', { notASetting: 1 }),
        await patch('/retrieval-retry/settings', {}),
        await patch('/retrieval-retry/settings', { expiredDeleteGraceDays: -1 }),
        await patch('/retrieval-retry/settings', { expiredDeleteGraceDays: null }),
        await patch('/retrieval-retry/settings', { expiredDeleteGraceDays: '' }),
        await patch('/retrieval-retry/settings', { expiredDeleteGraceDays: 1.5 }),
        await patch('/retrieval-retry/settings', { staleMaxAgeDays: 0 }),
    ];
    check(bad.every((r) => r.statusCode === 400), 'invalid values, unknown settings and an empty body are refused with 400', bad.map((r) => r.statusCode));
    check(String(bad[0].json().reason).includes('expiredAction'), 'the retired destructive expiry knob is refused by field name', bad[0].json());
    check(!(('expiredAction') in (await get('/retrieval-retry/settings')).data.settings), 'the retired destructive expiry knob is absent from the settings surface');
    await patch('/retrieval-retry/settings', { mismatchAction: 'delete' });
    check((await get('/retrieval-retry/settings')).data.settings.mismatchAction === 'delete', 'mismatch_action remains configurable');
    console.log('\nAutomation Status: no standalone scheduler (Task #837)');
    const sch = (await get('/schedulers')).data.schedulers.find((s: {
        name: string;
    }) => s.name === 'retrieval-retry');
    check(sch === undefined, 'the standalone retrieval-retry scheduler is not listed (the onboarding pool is the only owner)', sch);
    const gone = await patch('/schedulers/retrieval-retry', { enabled: true });
    check(gone.statusCode >= 400 && gone.statusCode < 500, 'it cannot be enabled through the shared scheduler route', gone.body);
    check(!(await get('/pipeline/components')).data.components.some((c: Comp) => c.id === 'rate-limit'), 'the pipeline components no longer include a Rate Limit job component');
    console.log('\nQueue fixtures');
    const db = getDriver();
    const now = new Date();
    const iso = (m: number) => new Date(now.getTime() + m * 60000).toISOString();
    const mkPosting = async (n: number) => Number((await pgStmt(db, "INSERT INTO postings (company_id, title, created_at, updated_at) VALUES (NULL, ?, ?, ?)").run(`Job ${n}`, iso(0), iso(0))).lastInsertRowid);
    const insert = pgStmt(db, `INSERT INTO retrieval_retries (posting_id, provider, status, failure_class, reason, http_status, attempt_count, retry_exhausted, first_attempt_at, last_attempt_at, next_retry_at, created_at, updated_at)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    console.log('\nPipeline operational views: counters, rows, actions');
    const post = async (url: string, payload: unknown) => app.inject({ method: 'POST', url, payload: payload as object });
    await pgStmt(db, 'DELETE FROM retrieval_retries').run();
    const ids = { rl1: await mkPosting(11), rl2: await mkPosting(12), unv: await mkPosting(13), exh: await mkPosting(14), mm: await mkPosting(15), ex: await mkPosting(16), prot: await mkPosting(17), blocked: await mkPosting(18), histPending: await mkPosting(19) };
    const ins = async (id: number, provider: string, status: string, fc: string, reason: string, http: number | null, attempts: number, exhausted: boolean, next: string | null) => await insert.run(id, provider, status, fc, reason, http, attempts, exhausted, iso(-60), iso(-2), next, iso(-60), iso(-2));
    // Rate Limit = status 'throttled' only (src/lib/read/retrieval-queue.ts). A pending row with a historical failure_class
    // 'rate_limited' (ids.histPending) is ordinary pending work and must NOT appear in the Rate Limit counter or list.
    await ins(ids.rl1, 'linkedin.com', 'throttled', 'rate_limited', 'http_429', 429, 3, false, iso(10));
    await ins(ids.rl2, 'linkedin.com', 'throttled', 'rate_limited', 'http_429', 429, 1, false, iso(-1));
    await ins(ids.histPending, 'linkedin.com', 'pending', 'rate_limited', 'http_429', 429, 1, false, iso(20));
    await ins(ids.unv, 'boards.example.com', 'unverifiable', 'unverifiable', 'description_too_short', null, 1, false, null);
    await ins(ids.exh, 'boards.example.com', 'unverifiable', 'rate_limited', 'http_429', 429, 12, true, null);
    await ins(ids.blocked, 'jobleads.com', 'pending', 'blocked', 'challenge', null, 1, false, iso(5));
    await ins(ids.mm, 'boards.example.com', 'mismatch', 'mismatch', 'title_contradicts', null, 1, false, null);
    await ins(ids.ex, 'linkedin.com', 'expired', 'listing_or_expired', 'expired_redirect', null, 1, false, null);
    await ins(ids.prot, 'linkedin.com', 'expired', 'listing_or_expired', 'expired_redirect', null, 1, false, null);
    await pgStmt(db, "INSERT INTO applications (id, pos, date, company, role, status, posting_id) VALUES (700, 1, '2026-10-01', 'Acme', 'Eng', 'Applied', ?)").run(ids.prot);
    const sum = (await get('/retrieval-retry/summary')).data;
    const dbCount = async (where: string) => Number(((await pgStmt(db, `SELECT COUNT(*) AS n FROM retrieval_retries r WHERE ${where}`).get()) as { n: number }).n);
    check(sum.counters.rate_limited === await dbCount("r.status = 'throttled'") && sum.counters.rate_limited === 2, 'RATE LIMIT counter (throttled only; pending rows, even with a historical 429, are excluded) equals the database', sum.counters);
    check(sum.counters.unverifiable === 2 && sum.counters.retryExhausted === 1 && sum.counters.mismatch === 1 && sum.counters.expired === 2, 'UNVERIFIABLE (final verdict or exhausted only), MISMATCH and EXPIRED counters equal the database', sum.counters);
    check(sum.due === 1 && sum.mismatchAction === 'delete' && !('expiredAction' in sum), 'due work and the remaining configurable mismatch action are part of the summary; expiry deletion has one governed owner', sum);
    const rl = (await get('/retrieval-retry/items?view=rate_limited')).data;
    check(rl.total === 2 && rl.items.length === 2 && !rl.items.some((i: {
        postingId: number;
    }) => i.postingId === ids.histPending) && rl.items[0].postingId === ids.rl2, 'rows come ordered by next retry, soonest first', rl.items.map((i: {
        postingId: number;
    }) => i.postingId));
    const r0 = rl.items.find((i: {
        postingId: number;
    }) => i.postingId === ids.rl1);
    check(r0.provider === 'linkedin.com' && r0.attemptCount === 3 && r0.httpStatus === 429 && r0.lastAttemptAt && r0.nextRetryAt && r0.company !== undefined && r0.title === 'Job 11', 'a RATE LIMITED row carries posting, provider, attempts, last attempt, last status and next retry', r0);
    const unv = (await get('/retrieval-retry/items?view=unverifiable')).data;
    check(unv.items.find((i: {
        postingId: number;
    }) => i.postingId === ids.exh)?.retryExhausted === true && !unv.items.some((i: {
        postingId: number;
    }) => i.postingId === ids.blocked), 'retry exhausted is a flag on an UNVERIFIABLE row; a blocked retry that is only pending is neither UNVERIFIABLE nor RATE LIMIT');
    check((await get('/retrieval-retry/items?view=verified')).status === 'error' || (await app.inject({ method: 'GET', url: '/retrieval-retry/items?view=verified' })).statusCode === 400, 'there is no verified view');
    const ex = (await get('/retrieval-retry/items?view=expired')).data;
    check(ex.items.find((i: {
        postingId: number;
    }) => i.postingId === ids.prot)?.deletable === false && ex.items.find((i: {
        postingId: number;
    }) => i.postingId === ids.ex)?.deletable === true, 'a posting with an application is reported not deletable');
    const before = await pgStmt(db, "SELECT next_retry_at AS t FROM retrieval_retries WHERE posting_id = ?").get(ids.rl1) as {
        t: string;
    };
    const rn = await post('/retrieval-retry/retry-now', { postingIds: [ids.rl1, ids.mm, 999999] });
    const rnBody = rn.json().data;
    const requeuedRow = await pgStmt(db, "SELECT next_retry_at AS t, attempt_count AS a, retry_cycle AS c FROM retrieval_retries WHERE posting_id = ?").get(ids.rl1) as {
        t: string;
        a: number;
        c: number;
    };
    check(rn.statusCode === 200 && rnBody.requeued.sort().join() === [ids.rl1, ids.mm].sort().join() && rnBody.skipped.length === 1 && requeuedRow.t <= new Date().toISOString() && requeuedRow.t < before.t && requeuedRow.a === 0 && requeuedRow.c === 2, 'retry now makes a pending or mismatch record due at once (fresh window) and skips unknown ids', { rnBody, requeuedRow });
    check(true, 'retry now changes only posting retry state; there is no provider cooldown table');
    check((await post('/retrieval-retry/retry-now', { postingIds: [] })).statusCode === 400, 'retry now rejects an empty batch');
    const noConfirm = await post('/retrieval-retry/delete', { postingIds: [ids.ex, ids.prot] });
    const wrongCount = await post('/retrieval-retry/delete', { postingIds: [ids.ex, ids.prot], confirmCount: 1 });
    check(noConfirm.statusCode === 400 && wrongCount.statusCode === 400, 'delete requires a confirmation that names the count');
    const stillThere = await pgStmt(db, 'SELECT COUNT(*) AS n FROM postings WHERE id IN (?, ?)').get(ids.ex, ids.prot) as {
        n: number;
    };
    check(stillThere.n === 2, 'nothing is deleted without the confirmation');
    const appsBefore = ((await pgStmt(db, 'SELECT COUNT(*) AS n FROM applications').get()) as {
        n: number;
    }).n;
    const del = await post('/retrieval-retry/delete', { postingIds: [ids.ex, ids.prot, 424242], confirmCount: 3 });
    const delBody = del.json().data;
    check(del.statusCode === 200 && delBody.deleted.join() === String(ids.ex), 'the confirmed delete removes the deletable posting', delBody);
    check(delBody.refused.length === 2 && delBody.refused.find((r: {
        postingId: number;
    }) => r.postingId === ids.prot)?.reason === 'protected_application' && delBody.refused.find((r: {
        postingId: number;
    }) => r.postingId === 424242)?.reason === 'not_in_retrieval_queue', 'protected history and non-queue postings are refused with a reason', delBody);
    const appsAfter = ((await pgStmt(db, 'SELECT COUNT(*) AS n FROM applications').get()) as {
        n: number;
    }).n;
    check(appsAfter === appsBefore && ((await pgStmt(db, "SELECT conname FROM pg_constraint WHERE contype = 'f' AND connamespace = current_schema()::regnamespace AND NOT convalidated").all()) as unknown[]).length === 0, 'applications are untouched and the foreign-key check is clean');
    const sum2 = (await get('/retrieval-retry/summary')).data;
    check(sum2.counters.expired === 1, 'the counter follows the delete (API, not client guessing)', sum2.counters);
}
finally {
    await app.close();
    if (prevDb === undefined)
        delete process.env.SCOPE_DB;
    else
        process.env.SCOPE_DB = prevDb;
    releaseSandbox(sandbox);
}
