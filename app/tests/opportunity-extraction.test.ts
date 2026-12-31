// tests/opportunity-extraction.test.ts — Taiga SCOPE Story #193 / Tasks #218-#219 (Epic #186,
// ADR-0043 arrow A3, ADR-0044, ADR-0046). Opportunity Extraction as a stage: adapter dispatch by
// source kind + provider/sender, the zero/N opportunity output with per-link position and
// per-field reliability, the generic Gmail adapter reproducing the legacy heuristics
// bug-compatibly (Issues #178-#180 stay open and are evidenced here), the ATS adapter wrapping
// the provider output, and the queue guarantees the Story gate asks for: N opportunities traceable
// to 1 item, idempotent reprocessing, a replay that does not depend on order, a drainable queue.
// Throw-away databases only, no network.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { enqueueIntakeItem, countIntakeItemsByStatus } from '../src/intake-queue-store.ts';
import { buildEmailQueueItem, type EmailEnvelopePayload } from '../src/email-intake-envelope.ts';
import { buildAtsQueueItem, type AtsEnvelopePayload } from '../src/ats-scan-envelope.ts';
import {
  AdapterRegistry, NoAdapterError, claimForExtraction, completeExtractedItem, emptyDrainSummary, extractionError,
  type ExtractionAdapter,
} from '../src/opportunity-extraction.ts';
import { createGmailGenericAdapter, EMAIL_JOB_LINK_LIMIT } from '../src/extraction-adapters/gmail-generic.ts';
import { createAtsEnvelopeAdapter } from '../src/extraction-adapters/ats-envelope.ts';

const check = (ok: boolean, what: string) => (ok ? pass(what) : fail(what));

// Link resolution left the adapter (Story #194, Posting Enrichment): the adapter only reads the payload.
const gmail = createGmailGenericAdapter({ denylistKeywords: ['thank you for applying'] });
const job = (n: number) => `https://boards.greenhouse.io/acme/jobs/${n}`;
const mail = (messageId: string, subject: string, links: string[], from = 'Jobs <jobs@alerts.example.com>', body = 'Matches for you'): EmailEnvelopePayload =>
  ({ messageId, subject, from, senderDomain: 'alerts.example.com', date: 'Fri, 09 Oct 2026 01:20:54 +0000', labelIds: [], bodyText: body, links });

const dir = mkdtempSync(join(tmpdir(), 'scope-extraction-'));
try {
  console.log('\nAdapter dispatch (Story #193)');
  const specific: ExtractionAdapter = { id: 'gmail-linkedin@1', sourceKind: 'email', providers: ['LinkedIn'], extract: async () => ({ adapterId: 'gmail-linkedin@1', opportunities: [], status: 'success', extractionStatus: 'unrecognized' }) };
  const registry = new AdapterRegistry().register(gmail).register(createAtsEnvelopeAdapter()).register(specific);
  const pick = (sourceKind: 'email' | 'ats', providerHint: string | null) => registry.select({ sourceKind, originRef: 'x', providerHint, contentType: 'x' }).id;
  check(pick('email', 'alerts.example.com') === 'gmail-generic@1', 'an email with no specific adapter goes to the generic Gmail adapter');
  check(pick('email', 'linkedin') === 'gmail-linkedin@1', 'a provider-specific adapter wins over the generic one (case-insensitive hint)');
  check(pick('email', null) === 'gmail-generic@1', 'no provider hint falls back to the generic adapter of the kind');
  check(pick('ats', 'greenhouse') === 'ats-envelope@1', 'an ats item goes to the ats adapter and never to an email one');
  let threw = false;
  try { new AdapterRegistry().register(gmail).select({ sourceKind: 'ats', originRef: 'x', contentType: 'x' }); } catch (e) { threw = e instanceof NoAdapterError; }
  check(threw, 'a kind with no adapter is a NoAdapterError, not a silent skip');
  let dup = false;
  try { new AdapterRegistry().register(gmail).register(gmail); } catch { dup = true; }
  check(dup, 'registering the same adapter id twice is rejected');

  console.log('\nGeneric Gmail adapter: heuristics (digest attribution fixed in Story #269)');
  const two = await gmail.extract(buildEmailQueueItem(mail('m1', 'Acme - Backend Engineer', [job(1), job(2), 'https://example.com/about']), 'alerts.example.com'));
  check(two.opportunities.length === 2 && two.status === 'success' && two.extractionStatus === 'ok', 'two job links -> two opportunities, the non-job link is ignored');
  check(two.opportunities.map((o) => o.linkIndex).join() === '0,1' && two.opportunities[1].link === job(2), 'each opportunity carries its link position and the link as collected');
  check(two.opportunities.every((o) => Object.keys(o.detail).length === 0), 'the adapter does not resolve or canonicalize links any more (Posting Enrichment does, Story #194)');
  check(two.opportunities.every((o) => o.company.value === '' && o.company.reliability === 'absent' && o.title.value === ''), 'Issue #179 fixed: the subject of a multi-link message is NOT copied onto its links (absent, not wrong)');
  const one = await gmail.extract(buildEmailQueueItem(mail('m1b', 'Acme - Backend Engineer', [job(1)]), 'alerts.example.com'));
  check(one.opportunities[0].company.value === 'Acme' && one.opportunities[0].company.reliability === 'heuristic' && one.opportunities[0].company.source === 'subject' && one.opportunities[0].title.value === 'Backend Engineer', 'a single-link message keeps its subject company/title, marked heuristic and sourced from the subject');

  const slug = await gmail.extract(buildEmailQueueItem(mail('m2', 'Just a digest', ['https://jobs.example.com/us/job/senior-data-engineer--remote--0123456789abcdef0123']), 'x'));
  check(slug.opportunities[0]?.title.reliability === 'absent' && slug.opportunities[0].company.reliability === 'absent', 'with no subject title the adapter leaves title and company absent; the URL-slug fallback needs the resolved URL and is completed by Posting Enrichment');

  const lifecycle = await gmail.extract(buildEmailQueueItem(mail('m3', 'Thank you for applying to Globex', [job(3)]), 'x'));
  check(lifecycle.opportunities.length === 0 && lifecycle.extractionStatus === 'unrecognized' && lifecycle.status === 'success' && lifecycle.rejection?.decision === 'rejected_lifecycle_correspondence' && lifecycle.rejection.detail?.matched_denylist_term === 'thank you for applying', 'lifecycle correspondence yields zero opportunities, success/unrecognized, with the matched term');
  const nolink = await gmail.extract(buildEmailQueueItem(mail('m4', 'Newsletter', ['https://example.com/about']), 'x'));
  check(nolink.opportunities.length === 0 && nolink.rejection?.decision === 'rejected_no_job_link' && nolink.status === 'success', 'a message with no job link yields zero opportunities and is success, not an endless retry');

  const many = await gmail.extract(buildEmailQueueItem(mail('m5', 'Initech - Platform Engineer', Array.from({ length: 7 }, (_, i) => job(10 + i))), 'x'));
  check(many.opportunities.length === 7 && many.status === 'success' && !many.error && many.context?.jobLinksFound === 7, 'Issue #180 fixed: all 7 links are extracted, no truncation');
  const huge = await gmail.extract(buildEmailQueueItem(mail('m5b', 'Initech - Platform Engineer', Array.from({ length: EMAIL_JOB_LINK_LIMIT + 2 }, (_, i) => job(100 + i))), 'x'));
  check(huge.opportunities.length === EMAIL_JOB_LINK_LIMIT && huge.status === 'partial' && huge.error?.class === 'link_cap_truncated', 'above the safety bound the truncation is reported on the item, never silent');
  const unresolved = await gmail.extract(buildEmailQueueItem(mail('m6', 'Acme - Dev', [job(20), 'https://boards.greenhouse.io/acme/dead/1']), 'x'));
  check(unresolved.status === 'success' && unresolved.opportunities.length === 2 && unresolved.error === undefined, 'a link the adapter cannot judge stays an opportunity; unresolved/blocked links are Posting Enrichment\'s call');

  console.log('\nATS envelope adapter: the provider output, wrapped');
  const jobs = [
    { title: 'Strategic Finance Lead', url: 'https://boards.example.com/acme/1', company: 'Acme', location: 'Remote', extra: { id: 1 } },
    { title: 'Controller', url: 'https://boards.example.com/acme/2', company: '', location: 'NYC' },
    { title: 'Analyst', url: 'https://boards.example.com/acme/3', company: 'Acme' },
  ];
  const envelope = (runId: string, sourceName: string, providerId: string, name: string): AtsEnvelopePayload => ({ runId, sourceName, providerId, target: { name, isBoard: false, careersUrl: `https://boards.example.com/${name}`, sourceRegistryId: null }, fetchedAt: '2026-10-09T00:00:00.000Z', jobs });
  const ats = createAtsEnvelopeAdapter();
  const api = await ats.extract(buildAtsQueueItem(envelope('r1', 'greenhouse-api', 'greenhouse', 'Acme'), 0));
  check(api.opportunities.length === 3 && api.opportunities.every((o, i) => JSON.stringify(o.detail.job) === JSON.stringify(jobs[i])), 'one opportunity per job, in provider order, each with the provider record untouched');
  check(api.opportunities.map((o) => o.linkIndex).join() === '0,1,2' && api.opportunities[0].link === jobs[0].url, 'the link position and the job URL are carried');
  check(api.opportunities[0].title.reliability === 'verbatim' && api.opportunities[0].title.source === 'greenhouse-api' && api.opportunities[1].company.reliability === 'absent', 'an API provider is verbatim; a missing company is absent');
  const parsed = await ats.extract(buildAtsQueueItem(envelope('r1', 'local-parser', 'local-parser', 'Boardy'), 1));
  check(parsed.opportunities[0].title.reliability === 'heuristic', 'the local HTML parser is marked heuristic');
  check(api.status === 'success' && api.extractionStatus === 'ok' && api.context?.target.name === 'Acme' && api.context.runId === 'r1', 'the item context keeps run, source label and target');

  console.log('\nQueue: traceability, idempotent reprocessing, replay, drainable');
  const db = new DbDriver(join(dir, 'queue.db'));
  const items = [
    buildEmailQueueItem(mail('q1', 'Acme - Backend Engineer', [job(1), job(2)]), 'alerts.example.com'),
    buildEmailQueueItem(mail('q2', 'Thank you for applying to Globex', [job(3)]), 'hr.example.com'),
    buildEmailQueueItem(mail('q3', 'Initech - Platform', Array.from({ length: 7 }, (_, i) => job(30 + i))), 'alerts.example.com'),
    buildAtsQueueItem(envelope('run-a', 'greenhouse-api', 'greenhouse', 'Acme'), 0),
    buildAtsQueueItem(envelope('run-a', 'local-parser', 'local-parser', 'Boardy'), 1),
  ];
  for (const it of items) await enqueueIntakeItem(db, it);
  const full = new AdapterRegistry().register(gmail).register(ats);

  const snapshot = async (claimed: Awaited<ReturnType<typeof claimForExtraction>>, parallel: boolean) => {
    const run = async (item: (typeof claimed)[number]) => ({ item, output: await full.extract(item) });
    const results = parallel ? await Promise.all(claimed.map(run)) : await (async () => { const r = []; for (const c of claimed) r.push(await run(c)); return r; })();
    return results;
  };
  const key = (rs: Awaited<ReturnType<typeof snapshot>>) => JSON.stringify(rs.map((r) => [r.item.originRef, r.output.opportunities.map((o) => [o.linkIndex, o.link, null])]).sort());

  // First worker claims everything under a lease it then loses (crash): nothing completed.
  const first = await claimForExtraction(db, { owner: 'worker-1', sourceKind: 'email', leaseMs: -1 });
  const firstAts = await claimForExtraction(db, { owner: 'worker-1', sourceKind: 'ats', leaseMs: -1 });
  check(first.length === 3 && firstAts.length === 2, 'each kind is claimed only by its own consumer');
  const before = key(await snapshot([...first, ...firstAts], false));

  // Reprocessing: the expired leases return to retry and a second worker claims the same items again.
  const second = [...await claimForExtraction(db, { owner: 'worker-2', sourceKind: 'email', leaseMs: 60_000 }), ...await claimForExtraction(db, { owner: 'worker-2', sourceKind: 'ats', leaseMs: 60_000 })];
  check(second.length === 5 && second.every((i) => i.attempts === 2), 'a crashed worker\'s items are re-claimed (attempt 2) and not lost');
  const results = await snapshot(second, true);
  check(key(results) === before, 'REPLAY: re-extracting the same items (other worker, parallel instead of sequential) yields identical opportunities');

  const total = results.reduce((n, r) => n + r.output.opportunities.length, 0);
  const ids = results.flatMap((r) => r.output.opportunities.map((o) => `${r.item.intakeId}:${o.linkIndex}`));
  check(total === 2 + 0 + 7 + 3 + 3 && new Set(ids).size === total, `N opportunities trace to 1 item: ${total} opportunities, each unique by (intakeId, linkIndex)`);
  check(results.find((r) => r.item.originRef === 'q1')!.output.opportunities.length === 2 && results.find((r) => r.item.originRef === 'q2')!.output.opportunities.length === 0, 'one item can yield N and another zero');

  const summary = emptyDrainSummary(second.length);
  for (const { item, output } of results) await completeExtractedItem(db, summary, item, 'worker-2', { kind: 'extracted', output });
  check(summary.success === 5 && summary.partial === 0 && summary.failed === 0 && summary.leaseLost === 0 && summary.opportunities === total, 'per-entry summary: 5 success (no 5-link cap any more), opportunities counted');
  check(summary.byAdapter['gmail-generic@1'] === 3 && summary.byAdapter['ats-envelope@1'] === 2, 'the summary shows which adapter handled each item');
  const idem = emptyDrainSummary();
  await completeExtractedItem(db, idem, second[0], 'worker-2', { kind: 'extracted', output: results[0].output });
  check(idem.leaseLost === 1 && idem.success + idem.partial === 0, 'IDEMPOTENT: completing an item twice writes nothing the second time');
  const status = await countIntakeItemsByStatus(db);
  check(!status.pending && !status.running && !status.retry && status.success === 5 && !status.partial, `DRAINABLE: no pending/running/retry left (${JSON.stringify(status)})`);
  check((await claimForExtraction(db, { owner: 'worker-3', sourceKind: 'email', leaseMs: 60_000 })).length === 0, 'a drained queue yields nothing to claim');

  // Failure and retry are per entry and structured.
  await enqueueIntakeItem(db, buildEmailQueueItem(mail('q4', 'Boom', [job(40)]), 'alerts.example.com'));
  await enqueueIntakeItem(db, buildEmailQueueItem(mail('q5', 'Fine - Dev', [job(41)]), 'alerts.example.com'));
  const bad = await claimForExtraction(db, { owner: 'worker-4', sourceKind: 'email', leaseMs: 60_000 });
  const s2 = emptyDrainSummary(bad.length);
  for (const item of bad) {
    if (item.originRef === 'q4') await completeExtractedItem(db, s2, item, 'worker-4', { kind: 'retry', error: extractionError(new Error('scope-test unavailable'), true) });
    else await completeExtractedItem(db, s2, item, 'worker-4', { kind: 'extracted', output: await full.extract(item) });
  }
  const st2 = await countIntakeItemsByStatus(db);
  check(s2.retry === 1 && s2.success === 1 && st2.retry === 1, 'a failing entry goes to retry on its own and does not stop its sibling');
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
