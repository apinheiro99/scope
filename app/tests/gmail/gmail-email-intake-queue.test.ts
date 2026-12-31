// tests/gmail/gmail-email-intake-queue.test.ts — Taiga SCOPE Story #191 / Tasks #212-#213
// (Epic #186, ADR-0043 arrow A1, ADR-0044). Email Intake is collection-only: it hands ONE
// envelope per Gmail message to the Unified Intake Queue and records the message in the
// checkpoint only after the queue confirmed it; the legacy extraction runs as the queue's
// consumer (the Story #193 bridge). Runs on throw-away databases and a local HTTP server;
// never opens the operational DB or Google.
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pass, fail, createSandbox, releaseSandbox } from '../helpers.mjs';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));
const sandbox = createSandbox('scope-email-queue-');
const savedLogDir = process.env.SCOPE_LOG_DIR;
process.env.SCOPE_LOG_DIR = join(sandbox, 'logs');

const { DbDriver } = await import('../../src/db/driver.ts');
const { collectMessages } = await import('../../src/gmail-intake.ts');
const { drainEmailQueue } = await import('../../src/opportunity-extraction-email.ts');
const { createGmailGenericAdapter } = await import('../../src/extraction-adapters/gmail-generic.ts');
const { AdapterRegistry } = await import('../../src/opportunity-extraction.ts');
const { parseEmailEnvelope, EMAIL_ENVELOPE_CONTENT_TYPE } = await import('../../src/email-intake-envelope.ts');
const { enqueueIntakeItem, claimIntakeItems, getIntakeItemByKey, countIntakeItemsByStatus } = await import('../../src/intake-queue-store.ts');
const { pipelineDbPathFor } = await import('../../src/lib/pipeline-db-path.ts');

const server = createServer((_req, res) => { res.statusCode = 200; res.end('ok'); });
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const jobUrl = (n: number) => `${base}/jobs/${n}/`;

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
function gmailMessage(id: string, subject: string, from: string, body: string) {
  return {
    id, labelIds: ['Label_jobs'],
    payload: {
      mimeType: 'text/plain',
      headers: [{ name: 'Subject', value: subject }, { name: 'From', value: from }, { name: 'Date', value: 'Fri, 09 Oct 2026 01:20:54 +0000' }],
      body: { data: b64(body) },
    },
  };
}
const MESSAGES: Record<string, ReturnType<typeof gmailMessage>> = {
  m1: gmailMessage('m1', 'Acme - Backend Engineer', 'Jobs <jobs@alerts.example.com>', `Two matches:\n${jobUrl(1)}\n${jobUrl(2)}\n`),
  m2: gmailMessage('m2', 'Thank you for applying to Globex', 'HR <hr@globex.example.com>', `Your application was received. ${jobUrl(3)}`),
  m3: gmailMessage('m3', 'Initech - Platform Engineer', 'Jobs <jobs@alerts.example.com>', Array.from({ length: 7 }, (_, i) => jobUrl(10 + i)).join('\n')),
  m4: gmailMessage('m4', 'Just a newsletter', 'News <news@example.com>', 'Nothing job shaped here: https://example.com/about'),
};
const fakeGmail = (fetched: string[] = []) => ({
  users: { messages: { get: async ({ id }: { id: string }) => { fetched.push(id); return { data: MESSAGES[id] }; } } },
});
const stats = () => ({ seen: 0, already_processed: 0, fetch_errors: 0, rejected_lifecycle: 0, no_job_link: 0, unresolved: 0, duplicate: 0, imported: 0 });
const ids = (...n: string[]) => n.map((id) => ({ id }));

try {
  console.log('\nEmail Intake collection-only + queue handoff (Story #191)');
  const pipelineFile = join(sandbox, 'pipeline.md');
  const dbPath = pipelineDbPathFor(pipelineFile);
  const db = new DbDriver(dbPath);
  const q = <T>(sql: string) => db.query<T>(sql);
  const noop = () => undefined;

  // 1. Collector: one envelope per message, everything handed over, parser never runs.
  const marked: string[] = [];
  const first = await collectMessages({
    runId: 'run-1', gmail: fakeGmail(), messages: ids('m1', 'm2', 'm3', 'm4'), seenMessageIds: new Set(), concurrency: 1,
    stats: stats(), audit: noop, queueDb: db, markProcessed: async (id) => { marked.push(id); },
  });
  const items = await q<{ origin_ref: string; source_kind: string; status: string; provider_hint: string; content_type: string; collector: string }>(
    'SELECT origin_ref, source_kind, status, provider_hint, content_type, collector FROM intake_items ORDER BY origin_ref');
  check(items.length === 4 && items.map((i) => i.origin_ref).join() === 'm1,m2,m3,m4', 'one queue item per Gmail message, keyed by message id (denylisted and link-less messages included)');
  check(items.every((i) => i.source_kind === 'email' && i.status === 'pending' && i.collector === 'gmail-intake@1' && i.content_type === EMAIL_ENVELOPE_CONTENT_TYPE && i.provider_hint === (i.origin_ref === 'm2' ? 'HR' : i.origin_ref === 'm4' ? 'News' : 'Jobs')), 'envelope carries source kind, collector, content type and the sender label as provider hint; status pending');
  const m3 = parseEmailEnvelope((await getIntakeItemByKey(db, 'email', 'm3'))!);
  check(m3.links.length === 7 && m3.subject.startsWith('Initech') && m3.from.includes('jobs@alerts.example.com') && m3.senderDomain === 'alerts.example.com' && m3.labelIds[0] === 'Label_jobs' && m3.bodyText.includes(jobUrl(10)), 'payload keeps origin and the full decoded message: all 7 links (more than the legacy cap), headers, labels, body');
  const origin = (await getIntakeItemByKey(db, 'email', 'm1'))!.originTimestamp;
  check(origin === '2026-10-09T01:20:54.000Z', 'origin_timestamp is the parsed Date header');
  check(marked.join() === 'm1,m2,m3,m4' && first.newlyProcessedIds.length === 4, 'every message is checkpointed, each after its enqueue');
  const pipelineRows = (await q<{ n: number }>('SELECT COUNT(*) AS n FROM postings'))[0].n;
  check(pipelineRows === 0, 'the collector alone writes no opportunities: independent of the parser');

  // 2. Rerun after a lost checkpoint: nothing is duplicated, the stored payload is not overwritten.
  const rerun = await collectMessages({
    runId: 'run-2', gmail: fakeGmail(), messages: ids('m1', 'm2', 'm3', 'm4'), seenMessageIds: new Set(), concurrency: 2,
    stats: stats(), audit: noop, queueDb: db, markProcessed: async () => undefined,
  });
  check((await q<{ n: number }>('SELECT COUNT(*) AS n FROM intake_items'))[0].n === 4 && rerun.newlyProcessedIds.length === 4, 're-collecting the same messages writes the queue once per identity');

  // 3. A message already in the checkpoint is not fetched again.
  const fetched: string[] = [];
  await collectMessages({
    runId: 'run-3', gmail: fakeGmail(fetched), messages: ids('m1', 'm2'), seenMessageIds: new Set(['m1']), concurrency: 1,
    stats: stats(), audit: noop, queueDb: db, markProcessed: async () => undefined,
  });
  check(fetched.join() === 'm2', 'checkpointed messages are skipped without a Gmail fetch');

  // 4. The message joins the checkpoint only after the queue confirms: a failing queue marks nothing.
  const broken = new DbDriver(join(sandbox, 'broken.db'));
  await broken.close();
  const markedOnFailure: string[] = [];
  let threw = false;
  try {
    await collectMessages({
      runId: 'run-4', gmail: fakeGmail(), messages: ids('m1'), seenMessageIds: new Set(), concurrency: 1,
      stats: stats(), audit: noop, queueDb: broken, markProcessed: async (id) => { markedOnFailure.push(id); },
    });
  } catch { threw = true; }
  check(threw && markedOnFailure.length === 0, 'when the enqueue fails the run fails and the message is NOT checkpointed (it is collected again next cycle)');

  // 5. Dry-run decodes but writes nothing.
  const dry = await collectMessages({
    runId: 'run-5', gmail: fakeGmail(), messages: ids('m1'), seenMessageIds: new Set(), concurrency: 1,
    stats: stats(), audit: noop, queueDb: null, markProcessed: async () => { throw new Error('dry-run must not checkpoint'); },
  });
  check(dry.preview.length === 1 && dry.newlyProcessedIds.length === 0, 'dry-run keeps the decoded envelope in memory and checkpoints nothing');

  // 6. An ATS item sits in the same queue: the email bridge must not take it.
  await enqueueIntakeItem(db, { sourceKind: 'ats', originRef: 'greenhouse:acme:1', collector: 'scan@1', contentType: 'application/json', payload: '{}' });
  const audits: Record<string, unknown>[] = [];
  const extractionStats = { rejected_lifecycle: 0, no_job_link: 0, unresolved: 0, duplicate: 0, imported: 0 };
  const options = {
    runId: 'run-6', dryRun: false, registry: new AdapterRegistry().register(createGmailGenericAdapter({ denylistKeywords: ['thank you for applying'] })), resolveTimeoutMs: 3000, pipelineFile,
    audit: (e: Record<string, unknown>) => { audits.push(e); },
    dependency: async <T>(_name: string, fn: () => T | Promise<T>) => fn(),
    stats: extractionStats, learnedSenders: {},
  };

  // 7. The bridge drains the queue with the legacy rules and records the outcome per item.
  const drained = await drainEmailQueue(db, options, 1);
  const byRef = Object.fromEntries((await q<{ origin_ref: string; status: string; extraction_status: string | null; last_error: string | null }>(
    "SELECT origin_ref, status, extraction_status, last_error FROM intake_items WHERE source_kind = 'email'")).map((r) => [r.origin_ref, r]));
  check(drained.claimed === 4 && drained.success === 4 && drained.partial === 0 && drained.leaseLost === 0, 'bridge claims the 4 email items and completes all 4 success (no 5-link cap since Story #269)');
  check(byRef.m1.status === 'success' && byRef.m1.extraction_status === 'ok', 'a normal message completes success/ok');
  check(byRef.m2.status === 'success' && byRef.m2.extraction_status === 'unrecognized' && extractionStats.rejected_lifecycle === 1, 'lifecycle correspondence and link-less messages complete success/unrecognized, never retried forever');
  check(byRef.m3.status === 'success' && byRef.m3.last_error === null, 'a 7-link message completes success: nothing is truncated any more (Issue #180)');
  const entries = (await q<{ n: number }>('SELECT COUNT(*) AS n FROM postings'))[0].n;
  check(entries === 2 + 7 && extractionStats.imported === entries, `${entries} opportunities imported (m1: 2, m3: all 7)`);
  const ats = await getIntakeItemByKey(db, 'ats', 'greenhouse:acme:1');
  check(ats?.status === 'pending' && ats.attempts === 0, 'an ATS item is left untouched by the email bridge');

  // 8. Draining again finds nothing and duplicates nothing.
  const again = await drainEmailQueue(db, { ...options, runId: 'run-7' }, 1);
  check(again.claimed === 0 && (await q<{ n: number }>('SELECT COUNT(*) AS n FROM postings'))[0].n === entries, 'a second drain claims nothing and writes nothing');

  // 9. Crash recovery: a bridge that died mid-item is recovered by the next drain, with no duplicate opportunities.
  const recover = await collectMessages({
    runId: 'run-8', gmail: fakeGmail(), messages: ids('m4'), seenMessageIds: new Set(), concurrency: 1,
    stats: stats(), audit: noop, queueDb: db, markProcessed: async () => undefined,
  });
  void recover;
  await db.exec("UPDATE intake_items SET status='pending', attempts=0, extraction_status=NULL WHERE origin_ref='m1'");
  await claimIntakeItems(db, { owner: 'dead-bridge', limit: 10, leaseMs: 1000, sourceKind: 'email', now: new Date(Date.now() - 3_600_000) });
  const crashed = await getIntakeItemByKey(db, 'email', 'm1');
  check(crashed?.status === 'running' && crashed.leaseOwner === 'dead-bridge', 'setup: an item is stranded running under a dead worker');
  const recovered = await drainEmailQueue(db, { ...options, runId: 'run-9', stats: { ...extractionStats } }, 1);
  const m1After = await getIntakeItemByKey(db, 'email', 'm1');
  check(recovered.claimed >= 1 && m1After?.status === 'success' && m1After.attempts === 2 && (await q<{ n: number }>('SELECT COUNT(*) AS n FROM postings'))[0].n === entries, 'the stranded item is recovered, re-extracted once more, and the dedup guard keeps the opportunities unique');

  // 10. An extraction crash puts the item back on the retry path and fails the run.
  await enqueueIntakeItem(db, { sourceKind: 'email', originRef: 'm5', collector: 'gmail-intake@1', contentType: EMAIL_ENVELOPE_CONTENT_TYPE, payload: JSON.stringify({ ...parseEmailEnvelope((await getIntakeItemByKey(db, 'email', 'm1'))!), messageId: 'm5', links: [jobUrl(99)] }) });
  let crash = '';
  try {
    await drainEmailQueue(db, { ...options, runId: 'run-10', dependency: async () => { throw new Error('scope-test unavailable'); } }, 1);
  } catch (e) { crash = (e as Error).message; }
  const m5 = await getIntakeItemByKey(db, 'email', 'm5');
  check(crash === 'scope-test unavailable' && m5?.status === 'retry' && m5.lastError?.class === 'extraction_error' && m5.lastError.retryable && m5.nextAttemptAt !== null, 'a failing extraction fails the run and leaves the item on retry with a backoff time and the error recorded');

  // 11. Posting Enrichment (Story #194): a blocked link (HTTP 403) is kept as a stub and the item is retried;
  // when the retry resolves the link, the stub is upgraded in place and the item completes.
  const m1env = parseEmailEnvelope((await getIntakeItemByKey(db, 'email', 'm1'))!);
  await enqueueIntakeItem(db, { sourceKind: 'email', originRef: 'm6', collector: 'gmail-intake@1', contentType: EMAIL_ENVELOPE_CONTENT_TYPE, payload: JSON.stringify({ ...m1env, messageId: 'm6', links: [jobUrl(777)] }) });
  const postingsBefore = (await q<{ n: number }>('SELECT COUNT(*) AS n FROM postings'))[0].n;
  const blockedStats = { rejected_lifecycle: 0, no_job_link: 0, unresolved: 0, duplicate: 0, imported: 0 };
  const blockedOpts = { ...options, runId: 'run-11', stats: blockedStats, resolveLink: async (u: string): Promise<[string, string]> => [u, 'http_403'] };
  const blockedRun = await drainEmailQueue(db, blockedOpts, 1);
  const m6a = await getIntakeItemByKey(db, 'email', 'm6');
  check(blockedRun.retry === 1 && m6a?.status === 'retry' && m6a.lastError?.class === 'link_blocked' && m6a.lastError.retryable, 'a blocked link ends the item in retry with class link_blocked (HTTP 403 never proves identity)');
  check(blockedStats.imported === 1 && (blockedStats as { blocked?: number }).blocked === 1 && (await q<{ n: number }>('SELECT COUNT(*) AS n FROM postings'))[0].n === postingsBefore + 1, 'legacy behavior kept: the candidate is imported as a stub, now counted as blocked');
  const stubSnap = (await q<{ capture_status: string }>(`SELECT s.capture_status FROM posting_snapshots s JOIN posting_sources ps ON ps.id = s.posting_source_id WHERE ps.intake_id = ${m6a!.intakeId}`))[0];
  check(stubSnap?.capture_status === 'blocked', 'the stub is persisted with a blocked snapshot (partial state visible)');
  await db.exec("UPDATE intake_items SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE origin_ref = 'm6'");
  const okRun = await drainEmailQueue(db, { ...options, runId: 'run-12', stats: { ...extractionStats }, resolveLink: async (): Promise<[string, string]> => [jobUrl(778), 'http_200'] }, 1);
  const m6b = await getIntakeItemByKey(db, 'email', 'm6');
  check(okRun.success === 1 && m6b?.status === 'success' && m6b.attempts === 2 && (await q<{ n: number }>('SELECT COUNT(*) AS n FROM postings'))[0].n === postingsBefore + 1, 'the retry resolves the link: the item completes success and no second posting appears');
  const evs = (await q<{ outcome: string }>(`SELECT outcome FROM posting_enrichment_events WHERE intake_id = ${m6a!.intakeId} ORDER BY id`)).map((r) => r.outcome).join();
  check(evs === 'blocked,merged', `the item's history is visible as events: ${evs}`);

  // 12. One claim per worker, and one transient database error retries that item without aborting the run.
  for (const [ref, n] of [['m7', 901], ['m8', 902]] as const) {
    await enqueueIntakeItem(db, { sourceKind: 'email', originRef: ref, collector: 'gmail-intake@1', contentType: EMAIL_ENVELOPE_CONTENT_TYPE, payload: JSON.stringify({ ...m1env, messageId: ref, links: [jobUrl(n)] }) });
  }
  const held: number[] = [];
  const flaky = await drainEmailQueue(db, {
    ...options, runId: 'run-13', stats: { ...extractionStats },
    dependency: async <T>(_name: string, fn: () => T | Promise<T>) => {
      held.push(Number((await q<{ n: number }>("SELECT COUNT(*) AS n FROM intake_items WHERE status = 'running'"))[0].n));
      if (held.length === 1) throw new Error('Connection terminated due to connection timeout');
      return fn();
    },
  }, 1);
  check(held.join() === '1,1', `a run holds a lease only on the item it is processing: ${held.join()}`);
  check(flaky.claimed === 2 && flaky.retry === 1 && flaky.success === 1, 'a transient database error puts that item on retry and the run continues');

  // 13. Learned-sender bounds are chronological, whatever the processing order (Issue #184).
  const senders: Record<string, { count_seen: number; count_imported: number; first_seen: string; last_seen: string }> = {};
  const newest = 'Fri, 09 Oct 2026 10:00:00 +0000';
  const oldest = 'Fri, 09 Oct 2026 11:00:00 +0300'; // 08:00Z: sorts after `newest` as text
  const latest = 'Fri, 09 Oct 2026 09:00:00 -0200'; // 11:00Z: sorts before `newest` as text
  for (const [ref, dateHeader, n] of [['d1', newest, 911], ['d2', oldest, 912], ['d3', latest, 913]] as const) {
    await enqueueIntakeItem(db, { sourceKind: 'email', originRef: ref, collector: 'gmail-intake@1', contentType: EMAIL_ENVELOPE_CONTENT_TYPE, payload: JSON.stringify({ ...m1env, messageId: ref, date: dateHeader, links: [jobUrl(n)] }) });
    await drainEmailQueue(db, { ...options, runId: `run-${ref}`, stats: { ...extractionStats }, learnedSenders: senders }, 1);
  }
  const bounds = senders[m1env.senderDomain];
  check(bounds.count_seen === 3 && bounds.first_seen === oldest && bounds.last_seen === latest, `first_seen is the earliest and last_seen the latest instant: ${JSON.stringify(bounds)}`);

  const counts = await countIntakeItemsByStatus(db);
  console.log(`      queue status counts at the end: ${JSON.stringify(counts)}`);
  await db.close();
} finally {
  server.close();
  if (savedLogDir === undefined) delete process.env.SCOPE_LOG_DIR; else process.env.SCOPE_LOG_DIR = savedLogDir;
  releaseSandbox(sandbox);
}
