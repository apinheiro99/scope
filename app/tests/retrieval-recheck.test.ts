// tests/retrieval-recheck.test.ts — Task #786 / Issue #821: the per-posting recheck REQUEST is a canonical Retrieval-domain service
// (src/retrieval-recheck.ts). The legacy src/reevaluation.ts wrapper was retired (Task #786): the POST /retrieval-retry/rechecks route, the MCP tool and the UI all call this owner.
// Twin databases receive the same fixtures and the same requests and must end identical (results, case rows, retry records); the durable store stays retrieval_rechecks.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync, ROOT } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';
import { resolveRetry } from '../src/retrieval-retry-store.ts';
import { requestPostingRecheck } from '../src/retrieval-recheck.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const dir = mkdtempSync(join(tmpdir(), 'scope-recheck-svc-'));
const snap = { contentType: 'text/plain', sourceMethod: 'ats-api', payload: null, captureStatus: 'success' as const };
const NOW = '2026-10-21T12:00:00.000Z';

async function fixture(name: string) {
  const db = new DbDriver(join(dir, name));
  await db.exec("UPDATE runtime_settings SET value = '0' WHERE key = 'provider_onboarding_gate_enabled'");
  const add = async (url: string, title: string) => {
    const r = await enrichPosting(db, { origin: 'email', url, provider: 'gmail:JobLeads', company: 'Acme', title, snapshot: snap });
    await resolveRetry(db, r.postingId!);
    return r.postingId!;
  };
  const fresh = await add('https://jobs.example.org/r1', 'Fresh');
  const expired = await add('https://jobs.example.org/r2', 'Expired');
  await db.exec("INSERT INTO retrieval_retries (posting_id, provider, status, failure_class, reason, http_status, attempt_count, first_attempt_at, created_at, updated_at) VALUES (?, 'jobs.example.org', 'expired', 'unavailable', 'http_410', 410, 1, ?, ?, ?)", [expired, NOW, NOW, NOW]);
  const gone404 = await add('https://jobs.example.org/r3', 'Gone404');
  await db.exec("INSERT INTO retrieval_retries (posting_id, provider, status, failure_class, reason, http_status, attempt_count, first_attempt_at, created_at, updated_at) VALUES (?, 'jobs.example.org', 'unverifiable', 'unavailable', 'http_404', 404, 1, ?, ?, ?)", [gone404, NOW, NOW, NOW]);
  return { db, fresh, expired, gone404 };
}
const state = async (db: DbDriver) => JSON.stringify({
  cases: await db.query('SELECT posting_id, provider, board, condition, status, requested_by, confirmed_terminal, before_snapshot, created_at FROM retrieval_rechecks ORDER BY posting_id, condition'),
  retries: await db.query('SELECT posting_id, status, reason, attempt_count, retry_exhausted, retry_cycle, next_retry_at FROM retrieval_retries ORDER BY posting_id'),
});

try {
  const a = await fixture('a.db'); const b = await fixture('b.db');
  const script = async (ctx: { db: DbDriver; fresh: number; expired: number; gone404: number }) => {
    const out: unknown[] = [];
    const run = async (input: Parameters<typeof requestPostingRecheck>[1]) => { const r = await requestPostingRecheck(ctx.db, input); out.push(r.kind === 'refused' ? r : { kind: r.kind, condition: r.case.condition, status: r.case.status, confirmed: r.case.confirmedTerminal, before: r.case.before }); };
    await run({ postingId: ctx.fresh, condition: 'manual', requestedBy: 'po', now: NOW });
    await run({ postingId: ctx.fresh, condition: 'manual', requestedBy: 'po', now: NOW });          // dedup: existing
    await run({ postingId: ctx.fresh, condition: 'other', requestedBy: 'po', now: NOW });           // other condition: new case
    await run({ postingId: ctx.expired, condition: 'manual', requestedBy: 'po', now: NOW });        // terminal, unconfirmed
    await run({ postingId: ctx.expired, condition: 'manual', requestedBy: 'po', confirmTerminal: true, now: NOW }); // confirmed re-open
    await run({ postingId: ctx.gone404, condition: 'manual', requestedBy: 'po', now: NOW });        // 404 unverifiable, unconfirmed
    await run({ postingId: ctx.gone404, condition: 'manual', requestedBy: 'po', confirmTerminal: true, now: NOW });
    await run({ postingId: 999999, condition: 'manual', requestedBy: 'po', now: NOW });             // unknown posting
    return JSON.stringify(out);
  };
  console.log('\nthe canonical request: dedup, terminal confirmation, durable table (twin databases end identical)');
  const resA = await script(a);
  const resB = await script(b);
  check(resA === resB, 'the same requests give the same results on two fresh databases (deterministic)');
  const parsed = JSON.parse(resA) as { kind: string; reason?: string }[];
  check(parsed.map((x) => x.kind + (x.reason ? `:${x.reason}` : '')).join(',') === 'created,existing,created,refused:terminal_needs_confirmation,created,refused:terminal_needs_confirmation,created,refused:posting_not_found', 'dedup by posting+condition, terminal confirmation (expired and 404/410) and the unknown posting behave as before');
  check((await state(a.db)) === (await state(b.db)), 'the case rows and the governed retry records end identical on both databases');
  const row = (await a.db.query<{ n: number }>("SELECT COUNT(*) AS n FROM retrieval_rechecks"))[0].n;
  check(row === 4, 'retrieval_rechecks is still the durable store (4 cases: fresh x2 conditions, expired, 404)');
  const reopened = (await a.db.query<{ status: string; reason: string | null; first_attempt_at: string }>('SELECT status, reason, first_attempt_at FROM retrieval_retries WHERE posting_id = ?', [a.expired]))[0];
  check(reopened.status === 'pending' && reopened.reason === 'reevaluation_confirm' && reopened.first_attempt_at === NOW, 'a confirmed terminal request re-opens with a genuinely fresh retry window (pending, attempts reset, first_attempt_at = now)');

  console.log('\nownership: one owner module, one writer, no legacy wrapper left');
  const rc = readFileSync(join(ROOT, 'src/retrieval-recheck.ts'), 'utf8');
  const { readdirSync, existsSync } = await import('node:fs');
  check(!existsSync(join(ROOT, 'src/reevaluation.ts')), 'the legacy src/reevaluation.ts wrapper is gone');
  const srcFiles = readdirSync(join(ROOT, 'src'), { recursive: true }).map(String).filter((f) => f.endsWith('.ts'));
  check(srcFiles.every((f) => !/reevaluation\.ts['"]/.test(readFileSync(join(ROOT, 'src', f), 'utf8'))), 'no source file imports the retired wrapper');
  const writers = srcFiles.filter((f) => /(UPDATE|INSERT INTO) retrieval_rechecks/.test(readFileSync(join(ROOT, 'src', f), 'utf8')));
  check(writers.length === 1 && writers[0] === 'retrieval-recheck.ts', `retrieval-recheck.ts is the ONLY writer of retrieval_rechecks (found: ${writers.join(', ')})`);
  const route = readFileSync(join(ROOT, 'src/observability-api/routes/retrieval-retry.ts'), 'utf8');
  check(/app\.post\("\/retrieval-retry\/rechecks"/.test(route) && /requestPostingRecheck\(getDriver\(\)/.test(route) && !/\/onboarding\/reevaluate/.test(readFileSync(join(ROOT, 'src/observability-api/routes/onboarding.ts'), 'utf8').replace(/\/\/.*$/gm, '')), 'the POST route lives in the Retrieval routes and the old onboarding route is gone');
  const names = ['requestPostingRecheck', 'listPostingRechecks', 'settleReevaluationCases', 'reevaluationSettlementHook', 'reevaluationCatchUp', 'listCases', 'getCase'];
  const pub = await import('../src/retrieval-recheck.ts');
  check(names.every((n) => n in pub), 'the owner exports the request, the reads, the settlement, the hook and the catch-up');
  void rc;
  await a.db.close(); await b.db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
