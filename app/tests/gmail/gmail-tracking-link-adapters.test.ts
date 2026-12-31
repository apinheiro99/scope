// tests/gmail/gmail-tracking-link-adapters.test.ts — Taiga SCOPE Story #270 (Issues #178, #182; Epic #40).
// Digests whose job links are tracking/gate links: the MyJobHelper adapter pairs every link with ITS own
// row (anchor text + the lines before it), never request those links, never treat unsubscribe/search/captcha links
// as jobs, and give a listing re-sent on another day the same identity. The HTML fixtures are real messages with
// every link payload replaced (tests/fixtures/email-html). Throw-away DB; the resolver is a stub that records calls.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pass, fail, createSandbox, releaseSandbox, ROOT } from '../helpers.mjs';

const check = (ok: boolean, what: string, detail?: unknown) => (ok ? pass(what) : fail(`${what}${detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`));
const sandbox = createSandbox('scope-tracking-links-');
const pipelineFile = join(sandbox, 'pipeline.md');
const savedEnv = { SCOPE_DB: process.env.SCOPE_DB, SCOPE_LOG_DIR: process.env.SCOPE_LOG_DIR, SCOPE_DATABASE_URL: process.env.SCOPE_DATABASE_URL };
if (!process.env.SCOPE_TEST_DATABASE_URL) throw new Error('gmail-tracking-link-adapters requires SCOPE_TEST_DATABASE_URL (disposable PostgreSQL only)');
delete process.env.SCOPE_DATABASE_URL; // A developer shell may carry the live URL; tests must never inherit it.
const imp = (p: string) => import(pathToFileURL(join(ROOT, p)).href);
const { pipelineDbPathFor } = await imp('src/lib/pipeline-db-path.ts');
const dbFile = pipelineDbPathFor(pipelineFile);
process.env.SCOPE_DB = dbFile;
process.env.SCOPE_LOG_DIR = join(sandbox, 'logs');

const { extractBodyAndLinks, extractAnchors, buildEmailAdapterRegistry, defaultConfig, senderDomain } = await imp('src/gmail-intake.ts');
const { parseMyJobHelperRow, parseMyJobHelperRows, digestFingerprint, createMyJobHelperAdapter } = await imp('src/extraction-adapters/digest-row-adapters.ts');
const { looksJobShaped } = await imp('src/extraction-adapters/gmail-generic.ts');
const { buildEmailQueueItem, EMAIL_ENVELOPE_CONTENT_TYPE } = await imp('src/email-intake-envelope.ts');
const { DbDriver } = await imp('src/db/driver.ts');
const { enqueueIntakeItem } = await imp('src/intake-queue-store.ts');
const { drainEmailQueue } = await imp('src/opportunity-extraction-email.ts');

const html = (name: string) => readFileSync(join(ROOT, 'tests/fixtures/email-html', name), 'utf8');
/** The collector's own code path: Gmail payload -> body, links and anchors. */
function envelope(messageId: string, subject: string, from: string, htmlBody: string) {
  const payload = { mimeType: 'text/html', body: { data: Buffer.from(htmlBody, 'utf8').toString('base64url') } };
  const [bodyText, links] = extractBodyAndLinks(payload);
  return { messageId, subject, from, senderDomain: senderDomain(from), date: 'Sat, 10 Oct 2026 10:00:00 +0000', labelIds: [], bodyText, links, anchors: extractAnchors(payload) };
}
const asInput = (env: ReturnType<typeof envelope>, hint: string) => ({ sourceKind: 'email' as const, originRef: env.messageId, providerHint: hint, contentType: EMAIL_ENVELOPE_CONTENT_TYPE, payload: JSON.stringify(env) });

try {
  console.log('\nTracking-link digests (Story #270)');

  // --- the collector keeps the anchors
  const koch = envelope('k1', 'Jobs at Planet Group, Ls Electric America and Dlb Associates', 'Koch Davis <kd@kochdavisjobs.com>', html('koch-davis-job-alert.html'));
  const mjh = envelope('m1', 'CITADEL ENTERPRISE AMERICAS LLC last minute opening', 'MJH <info@alerts.myjobhelper.com>', html('myjobhelper-alert.html'));
  check(koch.anchors.length > 8 && mjh.anchors.length === 34, 'collector stores the HTML anchors (Koch Davis, MyJobHelper)', { koch: koch.anchors.length, mjh: mjh.anchors.length });
  const planetAnchor = koch.anchors.find((a: any) => a.text.startsWith('Senior Substation'));
  check(planetAnchor?.text === 'Senior Substation Protection & Controls Engineer' && planetAnchor.before.slice(-2).join('|') === 'Planet Group|Springfield, IL', 'an anchor carries its decoded text and the company/location lines before it', planetAnchor);

  // --- Koch Davis is retired (Taiga Issue #443): no adapter, and its digests yield no opportunity
  check(!looksJobShaped('https://kochdavisjobs.com/redirect/job-captcha?payload=abc') && !looksJobShaped('https://kochdavisjobs.com/job?payload=abc'), 'the generic adapter does not treat Koch Davis gate links as jobs (Issue #182)');
  const genericOut = await buildEmailAdapterRegistry(defaultConfig()).select({ sourceKind: 'email', originRef: 'x', providerHint: 'Koch Davis', contentType: 'x' }).extract(asInput(koch, 'Koch Davis'));
  check(genericOut.opportunities.length === 0, 'a Koch Davis digest that still reaches Email Intake produces no opportunity', genericOut.opportunities.length);

  // --- MyJobHelper
  const p = parseMyJobHelperRow('Food Service Worker .... Estimated $12.80/hr - $19.20/hr - University of Springfield, Springfield , IL');
  check(p?.title === 'Food Service Worker' && p.company === 'University of Springfield' && p.location === 'Springfield, IL' && p.titleTruncated, 'row: salary stays out of the company; title marked truncated', p);
  check(parseMyJobHelperRow('Property Manager Estimated $29.60/hr - $44.40/hr - McCormack Baron Companies, Springfield , IL')?.titleTruncated === false, 'a full title (no dots) is not truncated');
  check(parseMyJobHelperRow('Assignment Desk Editor Estimated $41.60/hr - $62.40/hr - Univision Communications, Inc, Springfield , IL')?.company === 'Univision Communications, Inc', 'a company containing a comma keeps it');
  check(parseMyJobHelperRow('Insurance Specialist .... Leon Medical Centers, Springfield , IL')?.company === 'Leon Medical Centers', 'a row without salary parses by the truncation marker');
  check(parseMyJobHelperRow('Citadel Enterprise .... Springfield , IL') === null && parseMyJobHelperRow('View all now') === null && parseMyJobHelperRow('Unsubscribe from the list') === null && parseMyJobHelperRow('Click here.') === null, 'incomplete rows, buttons and unsubscribe anchors are not jobs');
  const rows = parseMyJobHelperRows(mjh.anchors);
  check(rows.length === 15, 'MyJobHelper: 15 complete rows from 34 anchors (the "Featured" duplicates, buttons and footer are skipped)', rows.length);
  check(rows.every((r: any) => !/\$|Estimated|\/hr/.test(r.company)), 'no salary inside any company name');
  const unsubAnchors = mjh.anchors.filter((a: any) => /unsubscribe|click here|view all|view jobs|yesterday|past 7/i.test(a.text) || a.text === '').map((a: any) => a.href);
  check(unsubAnchors.length >= 8 && rows.every((r: any) => !unsubAnchors.includes(r.href)), 'unsubscribe / preference / button links are never an opportunity link', unsubAnchors.length);

  // --- company-first layout: cell boundaries survive only in the body text
  const click = (i: number) => `https://clicks.alerts.myjobhelper.com/f/a/${i}`;
  const companyFirst = parseMyJobHelperRows(
    [
      { href: click(1), text: 'University of Springfield Research Assoc... Springfield, IL', before: [] },
      { href: click(2), text: 'Smith & Sons - Estimated $120,000/year - $180,000/year Lead Product ... Springfield, IL', before: [] },
      { href: click(3), text: 'View all now', before: [] },
    ],
    'University of Springfield    Research Assoc...    Springfield, IL\n  Smith &amp; Sons  -  Estimated $120,000/year - $180,000/year    Lead Product ...    Springfield, IL  \n',
  );
  check(companyFirst.length === 2 && companyFirst[0].company === 'University of Springfield' && companyFirst[0].title === 'Research Assoc' && companyFirst[0].location === 'Springfield, IL' && companyFirst[0].titleTruncated, 'company-first row without salary', companyFirst);
  check(companyFirst[1]?.company === 'Smith & Sons' && companyFirst[1].title === 'Lead Product' && companyFirst[1].titleTruncated, 'company-first row with salary and an HTML entity in the company', companyFirst[1]);

  // --- MyJobHelper company-then-title cells (two layouts the flat anchor text cannot split)
  const cellsOf = (i: number, ...cells: string[]) => ({ href: click(i), text: cells.join(' '), before: [], cells });
  const byCells = parseMyJobHelperRows([
    cellsOf(11, 'Baptist Health', 'Estimated $17.24/hr - Transporter, Patien..., Springfield , IL'),
    cellsOf(12, 'University of Springfield', 'Clinical Resea...', 'Springfield, IL'),
    cellsOf(13, 'Capital City Hospital', 'Patient Transporter..., Capital City , IL'),
    cellsOf(14, 'CareNow', 'Estimated $20/hr - Transporter, Ogdenville , IL'),
    cellsOf(15, 'Citadel Enterprise ....', 'Springfield , IL'),
    cellsOf(16, 'Environmental ...', 'University of Springfield | Springfield, IL'),
    cellsOf(17, 'Springfield, IL'), // a link that is only a place (production, 2026-12-27: it crashed the whole run)
  ]);
  check(JSON.stringify(byCells.map((r: any) => [r.company, r.title, r.location, r.titleTruncated])) === JSON.stringify([
    ['Baptist Health', 'Transporter, Patien', 'Springfield, IL', true],
    ['University of Springfield', 'Clinical Resea', 'Springfield, IL', true],
    ['Capital City Hospital', 'Patient Transporter', 'Capital City, IL', true],
    ['CareNow', 'Transporter', 'Ogdenville, IL', false],
  ]), 'company-then-title cells: single hourly salary stays out; incomplete and "Featured" rows are skipped', byCells);
  const cellAnchors = extractAnchors({ mimeType: 'text/html', body: { data: Buffer.from('<a href="https://x.test/a"><span>Baptist Health </span><div>Patient..., Springfield , IL</div></a>').toString('base64url') } });
  check(JSON.stringify(cellAnchors[0].cells) === JSON.stringify(['Baptist Health', 'Patient..., Springfield , IL']), 'the collector keeps the cell boundaries of an anchor', cellAnchors[0]);

  // --- Wellfound: blocks of the plain-text body, each closed by "Learn More <url>"
  const wfBody = [
    "<https://angel.co>", "", "Hi Sam! I've found 3 new jobs that might interest you!", "",
    "Founding Engineer", "", "Acme Labs / 1-10 Employees", "", " | Remote only, United States | 3 years of exp | Full-time", "",
    "Learn More", "<https://wellfound.com/jobs?from=email&job_listing_slug=111-founding-engineer>", "",
    "Founding Software Engineer", "", "Globex / 11-50 Employees", "", " $180–230k | In office, New York City, Seattle | 3 years of exp", "| Full-time", "",
    "Promoted Actively Hiring", "", "Our Take", "", "Globex builds things.", "",
    "Learn More", "<https://wellfound.com/job_ads/email_clicks/opaque-token>", "",
    "manage email preferences", "<https://wellfound.com/profile/edit/preferences>", "",
  ].join('\r\n');
  const wfEnv = { messageId: 'w1', subject: 'New jobs', from: 'Wellfound <team@hi.wellfound.com>', senderDomain: 'hi.wellfound.com', date: 'x', labelIds: [], bodyText: wfBody, links: [] };
  const wfRegistry = buildEmailAdapterRegistry(defaultConfig());
  const wfAdapter = wfRegistry.select({ sourceKind: 'email', originRef: 'w1', providerHint: 'Wellfound', contentType: 'x' });
  const wfOut = await wfAdapter.extract(asInput(wfEnv as any, 'Wellfound'));
  check(wfAdapter.id === 'wellfound@1' && JSON.stringify(wfOut.opportunities.map((o: any) => [o.company.value, o.title.value, o.detail.location.value, o.link, o.detail.resolveLink])) === JSON.stringify([
    ['Acme Labs', 'Founding Engineer', 'Remote only, United States', 'https://wellfound.com/jobs/111-founding-engineer', false],
    ['Globex', 'Founding Software Engineer', 'In office, New York City, Seattle', 'https://wellfound.com/job_ads/email_clicks/opaque-token', false],
  ]), 'Wellfound: every job block is extracted; the listing link is canonical and never requested', wfOut.opportunities);
  check(!wfOut.opportunities[0].detail.identityKey && wfOut.opportunities[1].detail.identityKey?.startsWith('digest-fingerprint:'), 'Wellfound: only the opaque promoted link needs a digest identity');

  // --- dispatch: MyJobHelper is OFF by default
  const cfg = defaultConfig();
  const pick = (c: any, hint: string) => buildEmailAdapterRegistry(c).select({ sourceKind: 'email', originRef: 'x', providerHint: hint, contentType: 'x' }).id;
  check(cfg.extractMyJobHelper === false && pick(cfg, 'MJH') === 'gmail-generic@1', 'MyJobHelper extraction is OFF by default: its mail goes to the generic adapter (no jobs), as before');
  check(pick({ ...cfg, extractMyJobHelper: true }, 'MJH') === 'myjobhelper@1' && pick(cfg, 'Koch Davis') === 'gmail-generic@1' && pick(cfg, 'LinkedIn Job Alerts') === 'gmail-generic@1', 'dispatch: MJH -> myjobhelper@1 when enabled, Koch Davis (retired) and others -> generic');

  // --- persistence: identity, idempotence, provenance, no request to tracking links
  const db = new DbDriver(dbFile);
  const n = async (sql: string) => Number((await db.query<{ n: number }>(sql))[0].n);
  const resolverCalls: string[] = [];
  const registry = buildEmailAdapterRegistry({ ...cfg, extractMyJobHelper: true });
  const stats = { rejected_lifecycle: 0, no_job_link: 0, unresolved: 0, duplicate: 0, imported: 0 };
  const opts = (runId: string) => ({
    runId, dryRun: false, registry, resolveTimeoutMs: 1000, pipelineFile,
    audit: () => undefined, dependency: async <T>(_n: string, fn: () => T | Promise<T>) => fn(), stats, learnedSenders: {},
    resolveLink: async (u: string): Promise<[string, string]> => { resolverCalls.push(u); return [u, 'http_200']; },
  });
  const enqueue = (env: ReturnType<typeof envelope>, hint: string) => enqueueIntakeItem(db, buildEmailQueueItem(env, hint));

  await enqueue(koch, 'Koch Davis');
  await enqueue(mjh, 'MJH');
  await drainEmailQueue(db, opts('tl-1'), 1);
  check(resolverCalls.length === 0, 'no tracking/gate link was ever passed to the link resolver', resolverCalls);
  check((await n('SELECT COUNT(*) AS n FROM postings')) === 15, 'persisted: 15 MyJobHelper postings and none from the retired Koch Davis digest');
  check((await n("SELECT COUNT(*) AS n FROM posting_facts WHERE company_name = 'University of Springfield' AND title = 'Food Service Worker' AND extraction_method = 'heuristic'")) === 1, 'MyJobHelper truncated title is stored as heuristic');

  // next day: the same listings arrive with new per-email tokens
  const reissue = (env: ReturnType<typeof envelope>, id: string, tag: string) => {
    const swap = (s: string) => s.replace(/TOKEN/g, `${tag}TOKEN`);
    return { ...env, messageId: id, bodyText: swap(env.bodyText), links: env.links.map(swap), anchors: env.anchors.map((a: any) => ({ ...a, href: swap(a.href) })) };
  };
  await enqueue(reissue(mjh, 'm2', 'd2'), 'MJH');
  await drainEmailQueue(db, opts('tl-2'), 1);
  check((await n('SELECT COUNT(*) AS n FROM postings')) === 15, 'the same listings re-sent with new tokens add no posting', await n('SELECT COUNT(*) AS n FROM postings'));
  check((await n("SELECT COUNT(*) AS n FROM posting_sources WHERE provider = 'gmail:Koch Davis'")) === 0 && (await n("SELECT COUNT(*) AS n FROM posting_sources WHERE provider = 'gmail:MJH'")) === 30, 'every sighting is kept as a source row (provenance), attached to the single posting');
  check(resolverCalls.length === 0, 'still no request to any tracking link after the second day');
  // same e-mail collected again: idempotent
  await enqueue(reissue(mjh, 'm2', 'd2'), 'MJH');
  await drainEmailQueue(db, opts('tl-3'), 1);
  check((await n('SELECT COUNT(*) AS n FROM postings')) === 15, 're-collecting the very same message changes nothing');

  // distinct jobs are not merged by similarity
  check(digestFingerprint('Planet Group', 'Design Engineer', 'Springfield, IL') !== digestFingerprint('Planet Group', 'Design Engineer', 'Denver, CO') && digestFingerprint('Acme', 'Engineer', 'Springfield, IL') !== digestFingerprint('Acme Corp', 'Engineer', 'Springfield, IL'), 'fingerprint separates same title in another city and another company');
  check((await n("SELECT COUNT(*) AS n FROM posting_facts WHERE company_name = 'Planet Group'")) === 0, 'no posting exists for a company that only the retired Koch Davis digest carried');
  check(((await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM (SELECT posting_id FROM posting_sources GROUP BY posting_id HAVING COUNT(DISTINCT provider) > 1)"))[0].n) === 0, 'no posting mixes providers: a fingerprint only merges within its own provider');
  await db.close();
} finally {
  for (const [k, v] of Object.entries(savedEnv)) (v === undefined ? delete process.env[k] : (process.env[k] = v)); // leave the runner's isolation env as found
  releaseSandbox(sandbox);
}
