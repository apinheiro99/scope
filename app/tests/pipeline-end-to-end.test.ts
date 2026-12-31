// tests/pipeline-end-to-end.test.ts - Taiga Story #198 (Epic #186): ONE isolated database carries a
// message from Email Intake through the Unified Intake Queue, Opportunity Extraction, Posting
// Enrichment and Canonical Postings to Opportunity Ranking, and the API answers agree with the DB at
// every step. Covers the case with errors (blocked link -> retry -> recovery), idempotency (re-collect
// and re-drain), restart (stranded lease) and retention (payload cleared, key kept). Never opens the
// operational DB or Google; the "job pages" are a local HTTP server.
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pass, fail, createSandbox, releaseSandbox, ROOT } from './helpers.mjs';

const check = (ok: boolean, what: string, detail?: unknown) => (ok ? pass(what) : fail(`${what}${detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`));
const sandbox = createSandbox('scope-e2e-');
const pipelineFile = join(sandbox, 'pipeline.md');
const { pipelineDbPathFor } = await import(pathToFileURL(join(ROOT, 'src/lib/pipeline-db-path.ts')).href);
// Extraction persists to the DB derived from the pipeline file; the API must read the very same file.
const dbFile = pipelineDbPathFor(pipelineFile);
const savedEnv = { SCOPE_DB: process.env.SCOPE_DB, SCOPE_LOG_DIR: process.env.SCOPE_LOG_DIR };
process.env.SCOPE_DB = dbFile;
process.env.SCOPE_LOG_DIR = join(sandbox, 'logs');

const imp = (p: string) => import(pathToFileURL(join(ROOT, p)).href);
const { DbDriver } = await imp('src/db/driver.ts');
const { collectMessages } = await imp('src/gmail-intake.ts');
const { drainEmailQueue } = await imp('src/opportunity-extraction-email.ts');
const { createGmailGenericAdapter } = await imp('src/extraction-adapters/gmail-generic.ts');
const { AdapterRegistry } = await imp('src/opportunity-extraction.ts');
const { getIntakeItemByKey, claimIntakeItems, compactConfirmedIntakePayloads } = await imp('src/intake-queue-store.ts');
const { runRanking } = await imp('src/opportunity-ranking.ts');
const { ResumeStore } = await imp('src/resume-match/resume-store.ts');
const { buildServer } = await imp('src/observability-api/server.ts');
const { resetDbForTests } = await imp('src/observability-api/db.ts');
const { recordLivenessEvent } = await imp('src/liveness-store.ts');

const server = createServer((_req, res) => { res.statusCode = 200; res.end('ok'); });
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const jobUrl = (n: number) => `${base}/jobs/${n}/`;
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
const msg = (id: string, subject: string, from: string, body: string) => ({
  id, labelIds: ['Label_jobs'],
  payload: { mimeType: 'text/plain', headers: [{ name: 'Subject', value: subject }, { name: 'From', value: from }, { name: 'Date', value: 'Fri, 09 Oct 2026 01:20:54 +0000' }], body: { data: b64(body) } },
});
const MESSAGES: Record<string, ReturnType<typeof msg>> = {
  e1: msg('e1', 'Acme - Backend Engineer', 'Jobs <jobs@alerts.example.com>', `Two matches:\n${jobUrl(1)}\n${jobUrl(2)}\n`),
  e2: msg('e2', 'Thank you for applying to Globex', 'HR <hr@globex.example.com>', `Your application was received. ${jobUrl(3)}`),
  e3: msg('e3', 'Initech - Platform Engineer', 'Jobs <jobs@alerts.example.com>', `${jobUrl(20)}\n`),
};
const gmail = { users: { messages: { get: async ({ id }: { id: string }) => ({ data: MESSAGES[id] }) } } };
const stats = () => ({ seen: 0, already_processed: 0, fetch_errors: 0, rejected_lifecycle: 0, no_job_link: 0, unresolved: 0, duplicate: 0, imported: 0 });
const ids = (...n: string[]) => n.map((id) => ({ id }));
const noop = () => undefined;

try {
  console.log('\nEnd-to-end: Email Intake -> postings -> ranking -> API (Story #198)');
  const db = new DbDriver(dbFile);
  // Story #611: this suite is not about trust; the entry gate has its own suite (onboarding-entry-gate).
  await db.query("UPDATE runtime_settings SET value = '0' WHERE key = 'provider_onboarding_gate_enabled'");
  const n = async (sql: string) => Number((await db.query<{ n: number }>(sql))[0].n);
  resetDbForTests();
  const app = buildServer();
  const get = async (url: string) => (await app.inject({ method: 'GET', url })).json();
  const comp = async (id: string) => (await get('/pipeline/components')).data.components.find((c: { id: string }) => c.id === id);
  const metric = (c: { metrics: { key: string; value: unknown }[] }, k: string) => c.metrics.find((m) => m.key === k)?.value;

  // 1. Collect: 3 messages -> 3 queue items; nothing is a posting yet.
  await collectMessages({ runId: 'e2e-1', gmail, messages: ids('e1', 'e2', 'e3'), seenMessageIds: new Set(), concurrency: 1, stats: stats(), audit: noop, queueDb: db, markProcessed: async () => undefined });
  check((await n('SELECT COUNT(*) AS n FROM intake_items')) === 3 && (await n('SELECT COUNT(*) AS n FROM postings')) === 0, 'collect: 3 envelopes queued, 0 postings');
  let q = await comp('unified-intake-queue');
  check(metric(q, 'pending') === 3 && q.status === 'attention', 'API: queue shows 3 pending and is Attention (work is waiting)', q.metrics);
  check((await get('/postings')).status === 'no_data', 'API: /postings is no_data before extraction');

  // 2. Extract + enrich: e3's link is blocked (HTTP 403) -> stub + retry; the rest succeed.
  const extractionStats = { rejected_lifecycle: 0, no_job_link: 0, unresolved: 0, duplicate: 0, imported: 0 };
  const opts = {
    runId: 'e2e-2', dryRun: false, registry: new AdapterRegistry().register(createGmailGenericAdapter({ denylistKeywords: ['thank you for applying'] })), resolveTimeoutMs: 3000, pipelineFile,
    audit: noop, dependency: async <T>(_n: string, fn: () => T | Promise<T>) => fn(), stats: extractionStats, learnedSenders: {},
    resolveLink: async (u: string): Promise<[string, string]> => [u, u.includes('/jobs/20') ? 'http_403' : 'http_200'],
  };
  const drained = await drainEmailQueue(db, opts, 1);
  check(drained.claimed === 3 && drained.success === 2 && drained.retry === 1, 'extract: 2 success + 1 retry (blocked link)', drained);
  check((await n('SELECT COUNT(*) AS n FROM postings')) === 3, 'canonical postings: 2 resolved + 1 blocked stub');

  // 3. The verification gate (ELIGIBLE_SQL): an unverified posting is not served by the API or the ranking pool. The blocked stub keeps its
  //    retry, so it stays hidden; the two resolved postings are verified the way the retrieval worker does it (liveness event, retry closed).
  check((await get('/postings/summary')).data.total === 0, 'gate: no posting is served before retrieval has verified it');
  for (const r of await db.query<{ posting_id: number }>("SELECT DISTINCT posting_id FROM posting_sources WHERE canonical_url NOT LIKE '%/jobs/20%'")) {
    await recordLivenessEvent(db, { postingId: r.posting_id, result: 'active', code: 'retrieval_verified', reason: 'title_match' });
    await db.exec('DELETE FROM retrieval_retries WHERE posting_id = ?', [r.posting_id]);
  }

  // 3b. API agrees with the DB for what the gate releases (the 2 verified postings; the blocked stub stays out).
  const servedN = await n('SELECT COUNT(DISTINCT posting_id) AS n FROM posting_sources WHERE canonical_url NOT LIKE \'%/jobs/20%\'');
  const summary = await get('/postings/summary');
  check(summary.status === 'ok' && summary.data.total === servedN && servedN === 2, 'API: /postings/summary total equals the verified postings (the blocked stub is gated out)', summary);
  const listed = await get('/postings');
  check(listed.data.items.length === 2 && listed.data.items.every((i: { url: string | null }) => i.url?.startsWith(base)), 'API: /postings lists the 2 verified postings with their URLs');
  q = await comp('unified-intake-queue');
  check(metric(q, 'retry') === 1 && metric(q, 'success') === 2 && metric(q, 'total') === 3 && q.problems.some((p: string) => p.includes('waiting for a retry')), 'API: queue = 2 success + 1 retry, the retry is named in problems', q.problems);
  const enr = await comp('posting-enrichment');
  check(metric(enr, 'blocked') === 1 && enr.status === 'ok' && enr.problems.length === 0, 'API: Posting Enrichment counts the blocked link and asks nothing of the owner', enr.metrics);
  const cp = await comp('canonical-postings');
  check(metric(cp, 'postings') === 3 && metric(cp, 'withoutSource') === 0 && cp.status !== 'error', 'API: Canonical Postings = 3 postings, every one with a source', cp.metrics);

  // 4. Idempotency: re-collect and re-drain add nothing.
  await collectMessages({ runId: 'e2e-3', gmail, messages: ids('e1', 'e2', 'e3'), seenMessageIds: new Set(), concurrency: 1, stats: stats(), audit: noop, queueDb: db, markProcessed: async () => undefined });
  const again = await drainEmailQueue(db, { ...opts, runId: 'e2e-4' }, 1);
  check((await n('SELECT COUNT(*) AS n FROM intake_items')) === 3 && (await n('SELECT COUNT(*) AS n FROM postings')) === 3 && again.claimed === 0, 'idempotent: re-collect + re-drain add no item and no posting');

  // 5. Retry: after the backoff the link resolves; the stub is upgraded, not duplicated.
  await db.exec("UPDATE intake_items SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE status = 'retry'");
  const retried = await drainEmailQueue(db, { ...opts, runId: 'e2e-5', resolveLink: async (u: string): Promise<[string, string]> => [u, 'http_200'] }, 1);
  check(retried.success === 1 && (await n('SELECT COUNT(*) AS n FROM postings')) === 3, 'retry: the blocked item completes and no second posting appears');
  q = await comp('unified-intake-queue');
  check(metric(q, 'success') === 3 && q.status === 'ok', 'API: queue is Healthy after the retry', q.metrics);

  // 6. Restart: a worker that died holding a lease -> Error with an expired lease, then recovered.
  await db.exec("UPDATE intake_items SET status='pending', attempts=0, extraction_status=NULL WHERE origin_ref='e1'");
  await claimIntakeItems(db, { owner: 'dead-worker', limit: 1, leaseMs: 1000, sourceKind: 'email', now: new Date(Date.now() - 3_600_000) });
  q = await comp('unified-intake-queue');
  check(metric(q, 'staleLeases') === 1 && q.status === 'error', 'restart: the stranded lease is visible as Error in the API', q.problems);
  const rec = await drainEmailQueue(db, { ...opts, runId: 'e2e-6' }, 1);
  q = await comp('unified-intake-queue');
  check(rec.claimed >= 1 && (await n('SELECT COUNT(*) AS n FROM postings')) === 3 && metric(q, 'staleLeases') === 0 && q.status === 'ok', 'restart: the next drain recovers the item, postings stay 3, queue back to Healthy');

  // 7. Ranking: scores only postings that have JD text; the rest are reported as not scored. The upgraded stub is verified now (its link resolved),
  //    so all 3 postings pass the gate and enter the pool.
  for (const r of await db.query<{ id: number }>("SELECT id FROM postings WHERE id NOT IN (SELECT posting_id FROM liveness_events WHERE code = 'retrieval_verified')")) {
    await recordLivenessEvent(db, { postingId: r.id, result: 'active', code: 'retrieval_verified', reason: 'title_match' });
    await db.exec('DELETE FROM retrieval_retries WHERE posting_id = ?', [r.id]);
  }
  await new ResumeStore(db).create('Main', '**Senior Backend Engineer**\nPython');
  await runRanking(db, { city: null, country: 'United States' });
  const matches = await db.query<{ status: string; percent: number | null }>('SELECT status, percent FROM posting_matches');
  const scoredN = matches.length;
  // e1 is a 2-link digest whose subject is no longer copied onto its links (Issue #179): its two postings have no text to compare.
  check(scoredN === 1 && matches[0].status === 'not_enough_data' && matches[0].percent === null, 'ranking: only the posting with facts text is compared, and a title alone gives no percentage', matches);
  const rank = await comp('opportunity-ranking');
  check(metric(rank, 'scored') === scoredN && metric(rank, 'unscored') === 3 - scoredN, 'API: Opportunity Ranking scored/unscored match posting_matches', rank.metrics);

  // 8. Retention: past the period, a confirmed item's payload is cleared; its key and hash stay.
  const old = new Date(Date.now() + 40 * 86_400_000);
  await db.exec("UPDATE intake_items SET updated_at = '2026-01-01T00:00:00.000Z'");
  const cleared = await compactConfirmedIntakePayloads(db, 30, old);
  const e2 = await getIntakeItemByKey(db, 'email', 'e2');
  check(cleared === 3 && e2?.payload === null && !!e2.payloadHash && (await n('SELECT COUNT(*) AS n FROM intake_items')) === 3, 'retention: 3 payloads cleared, 3 keys + hashes kept, no row deleted');
  const afterRetention = await drainEmailQueue(db, { ...opts, runId: 'e2e-7' }, 1);
  check(afterRetention.claimed === 0 && (await n('SELECT COUNT(*) AS n FROM postings')) === 3, 'retention: nothing is re-extracted from a cleared payload');
  await db.close();
  await app.close();
} finally {
  server.close();
  for (const [k, v] of Object.entries(savedEnv)) (v === undefined ? delete process.env[k] : (process.env[k] = v)); // leave the runner's isolation env as found
  releaseSandbox(sandbox);
}
