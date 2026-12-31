// tests/reevaluation-get-read-only.test.ts — Task #786 / Issue #821: GET /retrieval-retry/rechecks is a PURE read (it replaced GET /onboarding/reevaluations). Until Task #786 it settled the open cases
// first (a GET wrote status, outcome, snapshots and finished_at and changed its own filtered answer; see git history for the characterization). Settlement now
// runs on the governed retrieval completion (reevaluationSettlementHook, covered by reevaluation-settlement-hook.test.ts), so a GET changes nothing.
import { pass, fail, createSandbox, releaseSandbox, ROOT } from './helpers.mjs';
import { pathToFileURL } from 'url';
import { join } from 'path';

const sandbox = createSandbox('reeval-get-');
const dbPath = join(sandbox, 'scope-test.db');
const prevDb = process.env.SCOPE_DB;
process.env.SCOPE_DB = dbPath;
const mod = (rel: string) => import(pathToFileURL(join(ROOT, rel)).href);
const { DbDriver } = await mod('src/db/driver.ts');
const { enrichPosting } = await mod('src/posting-enrichment.ts');
const { resolveRetry } = await mod('src/retrieval-retry-store.ts');
const { requestPostingRecheck } = await mod('src/retrieval-recheck.ts');
const check = (ok: boolean, msg: string) => (ok ? pass(msg) : fail(msg));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };

try {
  const db = new DbDriver(dbPath);
  const r = await enrichPosting(db, { origin: 'email', url: 'https://jobs.example.org/get1', provider: 'gmail:JobLeads', company: 'Acme', title: 'Get role', snapshot: snap });
  const id = r.postingId!;
  await resolveRetry(db, id);
  const created = await requestPostingRecheck(db, { postingId: id, condition: 'manual', requestedBy: 'po', now: new Date().toISOString() });
  check(created.kind === 'created' && created.case.status === 'queued', 'a queued case exists');
  // The governed lane verifies the posting and removes its record: nothing settles the case yet.
  await resolveRetry(db, id);
  const rowOf = async () => (await db.query<{ status: string; outcome: string | null; after_snapshot: string | null; finished_at: string | null }>('SELECT status, outcome, after_snapshot, finished_at FROM retrieval_rechecks WHERE posting_id = ?', [id]))[0];
  const pre = await rowOf();
  check(pre.status === 'queued' && pre.outcome === null && pre.after_snapshot === null && pre.finished_at === null, 'the case is queued: no outcome, no after snapshot');
  await db.close();

  const { buildServer } = await mod('src/observability-api/server.ts');
  const { resetDbForTests, getDriver } = await mod('src/observability-api/db.ts');
  resetDbForTests();
  const app = buildServer();
  check((await app.inject({ method: 'GET', url: '/retrieval-retry/rechecks?status=bogus' })).statusCode === 400, 'an invalid status filter is a 400 (and settles nothing)');
  const stillQueued = (await getDriver().query('SELECT status FROM retrieval_rechecks WHERE posting_id = ?', [id]))[0] as { status: string };
  check(stillQueued.status === 'queued', 'the rejected request wrote nothing');

  const snapshotRows = async () => JSON.stringify(await getDriver().query('SELECT * FROM retrieval_rechecks ORDER BY id'));
  const beforeRows = await snapshotRows();
  const res = await app.inject({ method: 'GET', url: '/retrieval-retry/rechecks?status=queued' });
  const body = res.json() as { status: string; data: { cases: { status: string; postingId: number }[] } };
  check(res.statusCode === 200 && body.status === 'ok', 'GET answers 200');
  check((await snapshotRows()) === beforeRows, 'the GET wrote NOTHING: every retrieval_rechecks column is byte-identical before and after');
  check(body.data.cases.length === 1 && body.data.cases[0].status === 'queued' && body.data.cases[0].postingId === id, 'the ?status=queued answer still lists the case: the read does not change its own result');
  await app.inject({ method: 'GET', url: '/retrieval-retry/rechecks' });
  await app.inject({ method: 'GET', url: '/retrieval-retry/rechecks?status=done' });
  check((await snapshotRows()) === beforeRows, 'any number of GETs, with or without a filter, leaves the table untouched');
  const { reevaluationSettlementHook } = await mod('src/retrieval-recheck.ts');
  await reevaluationSettlementHook()(getDriver(), id, new Date().toISOString());
  const done = (await getDriver().query('SELECT status, outcome, after_snapshot, finished_at FROM retrieval_rechecks WHERE posting_id = ?', [id]))[0] as { status: string; outcome: string | null; after_snapshot: string | null; finished_at: string | null };
  check(done.status === 'done' && done.outcome === 'verified' && done.after_snapshot !== null && done.finished_at !== null, 'the governed settlement hook (not the GET) is what moves the case to done with its after snapshot');
  await app.close();
} finally {
  if (prevDb === undefined) delete process.env.SCOPE_DB; else process.env.SCOPE_DB = prevDb;
  releaseSandbox(sandbox);
}
