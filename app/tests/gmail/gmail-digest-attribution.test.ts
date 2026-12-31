// tests/gmail/gmail-digest-attribution.test.ts — Taiga SCOPE Story #269 (Issues #179, #180, #244; Epic #40).
// Real, sanitized e-mail envelopes (tests/fixtures/email-envelopes, query strings removed) prove that every
// job of a digest keeps its OWN company/title/location, that no job is dropped by the old 5-link cap, that
// non-job links of a job-board domain are not jobs, and that the facts name their real extraction method.
// Adapter checks are pure; the persistence checks run on a throw-away database with a stubbed link resolver.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pass, fail, createSandbox, releaseSandbox, ROOT } from '../helpers.mjs';

const check = (ok: boolean, what: string, detail?: unknown) => (ok ? pass(what) : fail(`${what}${detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`));
const sandbox = createSandbox('scope-digest-attr-');
const pipelineFile = join(sandbox, 'pipeline.md');
const imp = (p: string) => import(pathToFileURL(join(ROOT, p)).href);
const { pipelineDbPathFor } = await imp('src/lib/pipeline-db-path.ts');
const dbFile = pipelineDbPathFor(pipelineFile);
const savedEnv = { SCOPE_DB: process.env.SCOPE_DB, SCOPE_LOG_DIR: process.env.SCOPE_LOG_DIR };
process.env.SCOPE_DB = dbFile;
process.env.SCOPE_LOG_DIR = join(sandbox, 'logs');

const { createGmailGenericAdapter, EMAIL_JOB_LINK_LIMIT, looksJobShaped, guessCompanyTitle } = await imp('src/extraction-adapters/gmail-generic.ts');
const { parseViewJobBlocks, stripSalaryTail } = await imp('src/extraction-adapters/digest-blocks.ts');
const { EMAIL_ENVELOPE_CONTENT_TYPE, buildEmailQueueItem } = await imp('src/email-intake-envelope.ts');
const { AdapterRegistry } = await imp('src/opportunity-extraction.ts');
const { DbDriver } = await imp('src/db/driver.ts');
const { enqueueIntakeItem } = await imp('src/intake-queue-store.ts');
const { drainEmailQueue } = await imp('src/opportunity-extraction-email.ts');

const fixture = (name: string) => JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/email-envelopes', `${name}.json`), 'utf8'));
const asInput = (env: ReturnType<typeof fixture>, hint: string) => ({ sourceKind: 'email' as const, originRef: env.messageId, providerHint: hint, contentType: EMAIL_ENVELOPE_CONTENT_TYPE, payload: JSON.stringify(env) });
const adapter = createGmailGenericAdapter({ denylistKeywords: ['thank you for applying'] });

try {
  console.log('\nDigest attribution (Story #269)');

  // --- pure helpers
  check(stripSalaryTail('Meta: up to $247K/year') === 'Meta' && stripSalaryTail('Charles Schwab: up to $120K/year') === 'Charles Schwab' && stripSalaryTail('Acme - $120k') === 'Acme' && stripSalaryTail('Scale AI') === 'Scale AI', 'salary tail is dropped from a company name; plain names are untouched');
  const [gc, gt] = guessCompanyTitle('Senior Backend Engineer, Meta: up to $247K/year');
  check(!/\$/.test(gc), 'subject guess never leaves a salary inside the company', { gc, gt });
  check(guessCompanyTitle('Foo Corp: source: JobLeads')[1] === '', 'a "source:" fragment is never a title');
  check(!looksJobShaped('https://www.linkedin.com/comm/jobs/alerts?x=1') && !looksJobShaped('https://www.linkedin.com/jobs/search-results/?keywords=a') && !looksJobShaped('https://www.linkedin.com/comm/mypreferences/u/emailunsub') && looksJobShaped('https://www.linkedin.com/comm/jobs/view/4441921996/'), 'LinkedIn alert-management, search and unsubscribe links are not jobs; a view link is');

  // --- LinkedIn Job Alerts: 42 job links in one message, none may share another's values
  const li = fixture('linkedin-job-alert');
  const liOut = await adapter.extract(asInput(li, 'LinkedIn Job Alerts'));
  // The message prints each job several times (title/company/button links): the opportunities are the distinct job ids.
  const liViews = [...new Set(li.links.filter((u: string) => /linkedin\.com\/comm\/jobs\/view\//.test(u)).map((u: string) => u.match(/view\/(\d+)/)![1]))];
  check(liOut.opportunities.length === liViews.length && liViews.length >= 8, `LinkedIn digest: all ${liViews.length} distinct jobs become opportunities (3 of 8 were lost to the old 5-link cap, and repeated links of one job count once)`, { got: liOut.opportunities.length, expect: liViews.length });
  check(liOut.status === 'success' && !liOut.error, 'LinkedIn digest ends success, no truncation error');
  const first = liOut.opportunities[0];
  check(first.company.value === 'Scale AI' && first.title.value === 'AI Advisory Consultant' && first.detail.location?.value === 'New York City Metropolitan Area' && first.title.reliability === 'verbatim', 'link 1 carries its own block: AI Advisory Consultant / Scale AI / New York City Metropolitan Area (verbatim)', first);
  const second = liOut.opportunities[1];
  check(second.company.value === 'TD' && second.title.value === 'Financial Advisor - North Haverbrook, IL', 'link 2 carries ITS block (TD), not the first link\'s or the subject\'s', second);
  const pairs = new Set(liOut.opportunities.map((o: any) => `${o.company.value}|${o.title.value}`));
  check(pairs.size === liOut.opportunities.length, 'digest jobs are distinct company|title pairs (no subject value copied to every link)', { pairs: pairs.size, links: liOut.opportunities.length });
  check(liOut.opportunities.every((o: any) => o.company.value && o.title.value), 'every LinkedIn opportunity has a company and a title');
  check(!liOut.opportunities.some((o: any) => /alerts|search-results|premium|unsubscribe/.test(o.link)), 'no alert-management / search / premium link became an opportunity');

  // --- JobLeads: title and location per link, company honestly absent
  const jl = fixture('jobleads-digest');
  const jlOut = await adapter.extract(asInput(jl, 'JobLeads'));
  const jlJobs = jlOut.opportunities;
  check(jlJobs.length === 5, 'JobLeads digest: 5 jobs, one per View job link', jlJobs.length);
  check(jlJobs[0].title.value === 'Senior Software Engineer, Backend [32751]' && jlJobs[0].detail.location?.value === 'San Carlos, CA' && jlJobs[0].company.value === '' && jlJobs[0].company.reliability === 'absent', 'JobLeads link 1: own title and location; company absent, not borrowed from the subject', jlJobs[0]);
  check(new Set(jlJobs.map((o: any) => o.title.value)).size >= 4, 'JobLeads titles differ per link');

  // --- LinkedIn "Jobs that match your profile": the same block layout, real stored digest (Issue #247: such links had no facts)
  const li2 = fixture('linkedin-jobs-for-you');
  const li2Out = await adapter.extract(asInput(li2, 'LinkedIn'));
  const li2First = li2Out.opportunities[0];
  check(li2Out.opportunities.length === 6 && li2First.company.value === 'Citadel Securities' && li2First.title.value === 'Market Data Engineer' && li2First.detail.location?.value === 'Springfield', 'LinkedIn "jobs that match your profile": 6 jobs, each with its own title/company/location (Market Data Engineer / Citadel Securities / Springfield)', li2Out.opportunities.length);
  check(!li2Out.opportunities.some((o: any) => /search-results|mypreferences|alerts/.test(o.link)), 'the "See all jobs" search-results link of that digest is not an opportunity (Issue #247)');

  // --- parser contract: unknown layouts yield no block (no guessing)
  check(parseViewJobBlocks('Hello\nAcme\nSomewhere\nView job: https://example.org/job/1\n').size === 0, 'an unrecognised host produces no block');

  // --- single-link message keeps the subject guess, labelled heuristic
  const single = { messageId: 's1', subject: 'Acme - Backend Engineer', from: 'Jobs <jobs@alerts.example.com>', senderDomain: 'alerts.example.com', date: 'Fri, 09 Oct 2026 01:20:54 +0000', labelIds: [], bodyText: 'Apply: https://boards.greenhouse.io/acme/jobs/1', links: ['https://boards.greenhouse.io/acme/jobs/1'] };
  const so = await adapter.extract(asInput(single, 'Jobs'));
  check(so.opportunities.length === 1 && so.opportunities[0].company.value === 'Acme' && so.opportunities[0].company.reliability === 'heuristic', 'a single-job message still uses its subject, marked heuristic');
  const many = { ...single, messageId: 's2', bodyText: 'x', links: Array.from({ length: 7 }, (_, i) => `https://boards.greenhouse.io/acme/jobs/${i}`) };
  const mo = await adapter.extract(asInput(many, 'Jobs'));
  check(mo.opportunities.length === 7 && mo.opportunities.every((o: any) => o.company.value === '' && o.company.reliability === 'absent'), 'a 7-link digest of an unrecognised layout: 7 opportunities, subject company NOT copied to any of them', mo.opportunities.map((o: any) => o.company.value));
  const huge = { ...single, messageId: 's3', bodyText: 'x', links: Array.from({ length: EMAIL_JOB_LINK_LIMIT + 3 }, (_, i) => `https://boards.greenhouse.io/acme/jobs/${i}`) };
  const ho = await adapter.extract(asInput(huge, 'Jobs'));
  check(ho.opportunities.length === EMAIL_JOB_LINK_LIMIT && ho.status === 'partial' && ho.error?.class === 'link_cap_truncated', 'above the safety bound the item is partial with a link_cap_truncated error (never silent)');

  // --- persistence on a throw-away DB: facts, method, idempotence
  const db = new DbDriver(dbFile);
  const n = async (sql: string) => Number((await db.query<{ n: number }>(sql))[0].n);
  const enqueue = async (env: ReturnType<typeof fixture>, hint: string) => enqueueIntakeItem(db, buildEmailQueueItem(env, hint));
  await enqueue(li, 'LinkedIn Job Alerts');
  await enqueue(jl, 'JobLeads');
  const stats = { rejected_lifecycle: 0, no_job_link: 0, unresolved: 0, duplicate: 0, imported: 0 };
  const opts = {
    runId: 'attr-1', dryRun: false, registry: new AdapterRegistry().register(adapter), resolveTimeoutMs: 1000, pipelineFile,
    audit: () => undefined, dependency: async <T>(_n: string, fn: () => T | Promise<T>) => fn(), stats, learnedSenders: {},
    resolveLink: async (u: string): Promise<[string, string]> => [u, 'http_200'],
  };
  await drainEmailQueue(db, opts, 1);
  const expected = liViews.length + 5;
  check((await n('SELECT COUNT(*) AS n FROM postings')) === expected, `persisted: ${expected} postings from the two digests (${liViews.length} LinkedIn + 5 JobLeads)`, await n('SELECT COUNT(*) AS n FROM postings'));
  check((await n("SELECT COUNT(*) AS n FROM (SELECT company_name, title FROM posting_facts WHERE company_name <> '' GROUP BY company_name, title)")) >= liViews.length - 2, 'facts hold distinct company/title pairs, not the subject repeated');
  check((await n("SELECT COUNT(*) AS n FROM posting_facts WHERE company_name = 'Scale AI' AND title = 'AI Advisory Consultant' AND location = 'New York City Metropolitan Area' AND extraction_method = 'verbatim'")) === 1, 'Scale AI fact row: location stored, method verbatim');
  check((await n("SELECT COUNT(*) AS n FROM posting_facts WHERE extraction_method = 'verbatim' AND COALESCE(company_name, '') = '' AND title <> ''")) === 5, 'JobLeads facts (title+location copied, company absent) stay verbatim — only values present were copied');
  check((await n("SELECT COUNT(*) AS n FROM posting_facts WHERE company_name LIKE '%$%' OR company_name LIKE '%up to%'")) === 0, 'no salary inside any company name');
  // heuristic labelling
  const subjOnly = { ...single, messageId: 's4', links: ['https://boards.greenhouse.io/acme/jobs/99'], bodyText: 'Apply: https://boards.greenhouse.io/acme/jobs/99' };
  await enqueue(subjOnly, 'Jobs');
  await drainEmailQueue(db, { ...opts, runId: 'attr-2' }, 1);
  check((await n("SELECT COUNT(*) AS n FROM posting_facts WHERE company_name = 'Acme' AND extraction_method = 'heuristic'")) === 1, 'subject-derived company/title is stored with extraction_method heuristic (Issue #244)');
  // idempotence: the same envelopes collected again do not add postings
  const before = await n('SELECT COUNT(*) AS n FROM postings');
  await enqueue(li, 'LinkedIn Job Alerts');
  await enqueue(jl, 'JobLeads');
  await drainEmailQueue(db, { ...opts, runId: 'attr-3' }, 1);
  check((await n('SELECT COUNT(*) AS n FROM postings')) === before, 're-collecting the same digests adds no posting');
  await db.close();
} finally {
  for (const [k, v] of Object.entries(savedEnv)) (v === undefined ? delete process.env[k] : (process.env[k] = v)); // leave the runner's isolation env as found
  releaseSandbox(sandbox);
}
