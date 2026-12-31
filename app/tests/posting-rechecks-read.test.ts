// tests/posting-rechecks-read.test.ts — Task #786 / Issue #821: the standalone Re-evaluation Cases READ surface moved to the Retrieval domain.
// GET /retrieval-retry/rechecks (?postingId&status) replaces GET /onboarding/reevaluations and scope_reevaluations (-> scope_posting_rechecks). The manual
// per-posting action (POST /retrieval-retry/rechecks, scope_request_posting_recheck, the UI button with its terminal confirmation) stays; retrieval_rechecks is untouched.
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pass, fail, createSandbox, releaseSandbox, ROOT } from './helpers.mjs';
import { pathToFileURL } from 'url';

const sandbox = createSandbox('rechecks-read-');
const dbPath = join(sandbox, 'scope-test.db');
const prevDb = process.env.SCOPE_DB;
process.env.SCOPE_DB = dbPath;
const prevBk = process.env.SCOPE_BACKUP_DIR;
process.env.SCOPE_BACKUP_DIR = join(sandbox, 'bk');
const mod = (rel: string) => import(pathToFileURL(join(ROOT, rel)).href);
const { DbDriver } = await mod('src/db/driver.ts');
const { enrichPosting } = await mod('src/posting-enrichment.ts');
const { resolveRetry } = await mod('src/retrieval-retry-store.ts');
const { requestPostingRecheck, listCases } = await mod('src/retrieval-recheck.ts');
const check = (ok: boolean, msg: string) => (ok ? pass(msg) : fail(msg));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };

try {
  const db = new DbDriver(dbPath);
  const add = async (url: string, title: string) => {
    const r = await enrichPosting(db, { origin: 'email', url, provider: 'gmail:JobLeads', company: 'Acme', title, snapshot: snap });
    await resolveRetry(db, r.postingId!);
    return r.postingId!;
  };
  const p1 = await add('https://jobs.example.org/rc1', 'One');
  const p2 = await add('https://jobs.example.org/rc2', 'Two');
  const p3 = await add('https://jobs.example.org/rc3', 'Three');
  const now = new Date().toISOString();
  await requestPostingRecheck(db, { postingId: p1, condition: 'manual', requestedBy: 'po', now });
  await requestPostingRecheck(db, { postingId: p1, condition: 'title_mismatch', requestedBy: 'po', now });
  await requestPostingRecheck(db, { postingId: p2, condition: 'manual', requestedBy: 'po', now });
  await db.exec("UPDATE retrieval_rechecks SET status = 'done', outcome = 'verified', finished_at = ? WHERE posting_id = ? AND condition = 'title_mismatch'", [now, p1]);
  const expected = await listCases(db);
  const tableBefore = JSON.stringify(await db.query('SELECT * FROM retrieval_rechecks ORDER BY id'));
  await db.close();

  const { buildServer } = await mod('src/observability-api/server.ts');
  const { resetDbForTests, getDriver } = await mod('src/observability-api/db.ts');
  resetDbForTests();
  const app = buildServer();
  const get = async (url: string) => { const r = await app.inject({ method: 'GET', url }); return { code: r.statusCode, body: r.json() as { status: string; data?: { cases: { id: number; postingId: number; status: string }[] }; reason?: string } }; };

  console.log('\nparity with the previous read model (same case shape), now with filters');
  const all = await get('/retrieval-retry/rechecks');
  check(all.code === 200 && JSON.stringify(all.body.data!.cases) === JSON.stringify(JSON.parse(JSON.stringify(expected))), 'no filter returns exactly the cases the former list returned, same fields, same order');
  const one = await get(`/retrieval-retry/rechecks?postingId=${p1}`);
  check(one.body.data!.cases.length === 2 && one.body.data!.cases.every((c) => c.postingId === p1), 'postingId returns every condition of that posting only (what the posting page needs)');
  const st = await get('/retrieval-retry/rechecks?status=done');
  check(st.body.data!.cases.length === 1 && st.body.data!.cases[0].status === 'done', 'status filters as before');
  const both = await get(`/retrieval-retry/rechecks?postingId=${p1}&status=queued`);
  check(both.body.data!.cases.length === 1 && both.body.data!.cases[0].postingId === p1 && both.body.data!.cases[0].status === 'queued', 'postingId and status combine');
  check((await get('/retrieval-retry/rechecks?postingId=987654')).body.data!.cases.length === 0, 'an unknown posting is an empty list, not an error');

  console.log('\nvalidation and purity');
  check((await get('/retrieval-retry/rechecks?status=bogus')).code === 400 && (await get('/retrieval-retry/rechecks?postingId=abc')).code === 400 && (await get('/retrieval-retry/rechecks?postingId=0')).code === 400, 'bad status or postingId is a 400');
  check(JSON.stringify(await getDriver().query('SELECT * FROM retrieval_rechecks ORDER BY id')) === tableBefore, 'all these reads left retrieval_rechecks byte-identical (history preserved, nothing settled by a read)');

  console.log('\nretired read surface and preserved action');
  check((await get('/onboarding/reevaluations')).code === 404, 'GET /onboarding/reevaluations is gone (404): an external caller breaks explicitly and must move to /retrieval-retry/rechecks');
  const postJson = async (payload: unknown) => { const r = await app.inject({ method: 'POST', url: '/retrieval-retry/rechecks', payload: payload as Record<string, unknown> }); return { code: r.statusCode, body: r.json() as { status: string; data?: { created: boolean; case: { id: number } }; reason?: string } }; };
  const fresh = await postJson({ postingId: p2, condition: 'brand_new', requestedBy: 'po' });
  const dup = await postJson({ postingId: p2, condition: 'brand_new', requestedBy: 'po' });
  check(fresh.code === 201 && fresh.body.data?.created === true && dup.code === 200 && dup.body.data?.created === false && dup.body.data.case.id === fresh.body.data!.case.id, 'POST /retrieval-retry/rechecks: 201 created, then 200 existing (dedup by posting + condition)');
  check((await postJson({ postingId: 'x' })).code === 400 && (await postJson({ postingId: -1 })).code === 400, 'a bad postingId is a 400');
  const unknown = await postJson({ postingId: 987654, condition: 'manual' });
  check(unknown.code === 404 && unknown.body.reason === 'posting_not_found', 'an unknown posting is a 404 posting_not_found');
  const gone = await getDriver().query("SELECT id FROM postings WHERE id = ?", [p1]);
  await getDriver().exec("INSERT INTO retrieval_retries (posting_id, provider, status, failure_class, reason, http_status, attempt_count, first_attempt_at, created_at, updated_at) VALUES (?, 'jobs.example.org', 'expired', 'unavailable', 'http_410', 410, 1, ?, ?, ?) ON CONFLICT(posting_id) DO UPDATE SET provider=excluded.provider,status=excluded.status,failure_class=excluded.failure_class,reason=excluded.reason,http_status=excluded.http_status,attempt_count=excluded.attempt_count,first_attempt_at=excluded.first_attempt_at,updated_at=excluded.updated_at", [p3, now, now, now]);
  void gone;
  const refused = await postJson({ postingId: p3, condition: 'manual' });
  check(refused.code === 409 && refused.body.reason === 'terminal_needs_confirmation', 'a proven-gone posting without confirmation is a 409 terminal_needs_confirmation (explicit confirmation preserved)');
  const confirmed = await postJson({ postingId: p3, condition: 'manual', confirmTerminal: true });
  check(confirmed.code === 201 && confirmed.body.data?.case.id !== undefined, 'with confirmTerminal the same request is accepted (201)');
  mkdirSync(join(sandbox, 'bk', '.state'), { recursive: true });
  writeFileSync(join(sandbox, 'bk', '.state', 'operation.lock'), JSON.stringify({ pid: process.pid, operationId: 'test-op', kind: 'backup' }));
  const fenced = await postJson({ postingId: p2, condition: 'while_fenced' });
  rmSync(join(sandbox, 'bk', '.state', 'operation.lock'));
  check(fenced.code === 423, 'while a backup/restore holds the database the request is a 423 and writes nothing');
  check((await app.inject({ method: 'POST', url: '/onboarding/reevaluate', payload: { postingId: p2 } })).statusCode === 404, 'the old POST /onboarding/reevaluate is gone (404): an external caller breaks explicitly and must move to POST /retrieval-retry/rechecks');
  await app.close();

  console.log('\nno consumer of the old read remains');
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.name === 'node_modules' || e.name === '.next' ? [] : e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
  const sources = [...walk(join(ROOT, 'src')), ...walk(join(ROOT, 'web/src'))].filter((f) => /\.(ts|tsx)$/.test(f));
  const stale = sources.filter((f) => /\/onboarding\/reevaluations?\b|scope_reevaluations\b|scope_request_reevaluation\b|fetchReevaluations\b|requestReevaluation\b/.test(readFileSync(f, 'utf8').replace(/\/\/.*$/gm, ''))).map((f) => f.replace(ROOT, ''));
  check(stale.length === 0, `no API, MCP or web source still references the old route, tool or fetch (found: ${stale.join(', ') || 'none'})`);
  check(/fetchPostingRechecks\(postingId\)/.test(readFileSync(join(ROOT, 'web/src/components/onboarding/reevaluate-button.tsx'), 'utf8')) && /ReevaluateButton/.test(readFileSync(join(ROOT, 'web/src/app/postings/[id]/page.tsx'), 'utf8')), 'the posting page still renders the Re-evaluate button and it reads through the new endpoint');
} finally {
  if (prevDb === undefined) delete process.env.SCOPE_DB; else process.env.SCOPE_DB = prevDb;
  if (prevBk === undefined) delete process.env.SCOPE_BACKUP_DIR; else process.env.SCOPE_BACKUP_DIR = prevBk;
  releaseSandbox(sandbox);
}
