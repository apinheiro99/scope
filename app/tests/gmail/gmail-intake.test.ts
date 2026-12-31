import { DbDriver } from "../../src/db/driver.ts";
import { pgStmt } from "../support/pg-test-sql.ts";
// tests/gmail/gmail-intake.test.ts — regression suite for src/gmail-intake.ts
// (TypeScript replacement for gmail-intake.py). Covers the pure/local logic
// only — no Gmail API calls, no network resolveCanonical fetches.
//
// Run: node tests/gmail/gmail-intake.test.ts  (or via test-all.mjs --only gmail)
import { pass, fail, ROOT, rmSync } from '../helpers.mjs';
import { mkdtempSync, writeFileSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';

function openPipelineStore(dbPath) {
    return new DbDriver(dbPath);
}
const { loadConfig, defaultConfig, extractBodyAndLinks, guessSourceLabel, buildQuery, graduatedDomains, loadLearnedSenders, saveLearnedSenders, } = await import(pathToFileURL(join(ROOT, 'src', 'gmail-intake.ts')).href);
// Extraction/resolution/dedup left the collector (Taiga SCOPE Story #191); Opportunity Extraction owns them now.
const { isDenylisted, classifyMessageType, looksJobShaped, guessCompanyTitle, guessTitleFromUrl, normalizeKey, } = await import(pathToFileURL(join(ROOT, 'src', 'extraction-adapters', 'gmail-generic.ts')).href);
const { canonicalizePostingUrl: canonicalizeUrl } = await import(pathToFileURL(join(ROOT, 'src', 'posting-identity.ts')).href);
const { appendPending, canonicalUrlIsDuplicate, } = await import(pathToFileURL(join(ROOT, 'src', 'opportunity-extraction-email.ts')).href);
const { pipelineDbPathFor } = await import(pathToFileURL(join(ROOT, 'src', 'lib', 'pipeline-db-path.ts')).href);
function tmpDir() {
    return mkdtempSync(join(tmpdir(), 'gmail-intake-test-'));
}
// 1. defaultConfig shape --------------------------------------------------
// max_emails=300 has been the TS port's own default since its introduction
// (75aae24, Aug 21 2026) — the Python-era default of 50 this assertion
// checked never applied to gmail-intake.ts and was stale test debt.
{
    const cfg = defaultConfig();
    if (cfg.maxEmails === 300 && cfg.labels.includes('Jobs') && cfg.learnedSenderThreshold === 2) {
        pass('defaultConfig matches the current TS port defaults (max_emails=300, labels incl. Jobs, threshold=2)');
    }
    else {
        fail(`defaultConfig unexpected shape: ${JSON.stringify(cfg)}`);
    }
}
// 2. loadConfig merges YAML overrides -------------------------------------
{
    const dir = tmpDir();
    try {
        const cfgPath = join(dir, 'gmail-intake.yml');
        writeFileSync(cfgPath, 'max_emails: 5\nlabels:\n  - Jobs\n  - Custom\ninclude_broad_labels: true\n');
        const cfg = loadConfig(cfgPath);
        if (cfg.maxEmails === 5 && cfg.labels.join(',') === 'Jobs,Custom' && cfg.includeBroadLabels === true) {
            pass('loadConfig overrides defaults from YAML (max_emails, labels, include_broad_labels)');
        }
        else {
            fail(`loadConfig merge mismatch: ${JSON.stringify(cfg)}`);
        }
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
// 3. loadConfig on a missing file falls back to defaults -------------------
{
    const cfg = loadConfig('/nonexistent/gmail-intake.yml');
    if (cfg.maxEmails === 300) {
        pass('loadConfig falls back to defaultConfig() when the config file does not exist');
    }
    else {
        fail('loadConfig should silently fall back on a missing file, like the Python version');
    }
}
// 4. Lifecycle correspondence denylist -------------------------------------
{
    const hit = isDenylisted('Thank you for your application', 'body text', ['thank you for your application']);
    const miss = isDenylisted('New Senior Engineer role', 'apply now', ['thank you for your application']);
    if (hit === 'thank you for your application' && miss === null) {
        pass('isDenylisted rejects lifecycle correspondence and passes genuine job alerts through');
    }
    else {
        fail(`isDenylisted(hit=${JSON.stringify(hit)}, miss=${JSON.stringify(miss)})`);
    }
}
// 5. classifyMessageType: automated alert vs recruiter direct --------------
{
    const alert = classifyMessageType('LinkedIn Job Alerts <jobalerts-noreply@linkedin.com>', 'short body');
    const recruiter = classifyMessageType('Jane Recruiter <jane@agency.com>', 'Hi Alex, I saw your profile...');
    if (alert === 'alert' && recruiter === 'recruiter_direct') {
        pass('classifyMessageType distinguishes automated alerts from short direct recruiter emails');
    }
    else {
        fail(`classifyMessageType(alert=${alert}, recruiter=${recruiter})`);
    }
}
// 6. extractBodyAndLinks: HTML entity-unescapes hrefs and dedupes ---------
{
    const payload = {
        mimeType: 'multipart/alternative',
        parts: [
            {
                mimeType: 'text/html',
                body: { data: Buffer.from('<a href="https://boards.greenhouse.io/acme/jobs/123?ref=abc&amp;utm=1">Apply</a>').toString('base64url') },
            },
        ],
    };
    const [, links] = extractBodyAndLinks(payload);
    if (links.length === 1 && links[0] === 'https://boards.greenhouse.io/acme/jobs/123?ref=abc&utm=1') {
        pass('extractBodyAndLinks unescapes HTML entities in href values (query-string "&" survives)');
    }
    else {
        fail(`extractBodyAndLinks links = ${JSON.stringify(links)}`);
    }
}
// 7. looksJobShaped: domain hint and path hint ------------------------------
{
    const byDomain = looksJobShaped('https://boards.greenhouse.io/acme/jobs/123');
    const byPath = looksJobShaped('https://example.com/careers/senior-engineer');
    const neither = looksJobShaped('https://example.com/about-us');
    if (byDomain && byPath && !neither) {
        pass('looksJobShaped matches known job-board domains and generic /careers/ path hints, rejects unrelated pages');
    }
    else {
        fail(`looksJobShaped(domain=${byDomain}, path=${byPath}, neither=${neither})`);
    }
}
// 8. guessSourceLabel / guessCompanyTitle -----------------------------------
{
    const source = guessSourceLabel('"LinkedIn Job Alerts" <jobs-noreply@linkedin.com>');
    const [company, title] = guessCompanyTitle('Senior Engineer at Acme Corp');
    if (source === 'LinkedIn Job Alerts' && company === 'Acme Corp' && title === 'Senior Engineer') {
        pass('guessSourceLabel/guessCompanyTitle parse display name and "Title at Company" subjects');
    }
    else {
        fail(`source=${JSON.stringify(source)} company=${JSON.stringify(company)} title=${JSON.stringify(title)}`);
    }
}
// 9. PostgreSQL is the dedup authority: appendPending inserts once, then reports
//    the same canonical_url as a duplicate (canonicalUrlIsDuplicate + a
//    second appendPending call both agree) -------------------------------
{
    const dir = tmpDir();
    try {
        const pipelineFile = join(dir, 'pipeline.md');
        const url = 'https://boards.greenhouse.io/acme/jobs/1';
        const firstInsert = await appendPending(pipelineFile, url, 'Acme Corp', 'Senior Engineer', 'LinkedIn');
        const secondInsert = await appendPending(pipelineFile, url, 'Acme Corp', 'Senior Engineer', 'LinkedIn');
        const dupCheck = await canonicalUrlIsDuplicate(pipelineFile, url);
        const freshCheck = await canonicalUrlIsDuplicate(pipelineFile, 'https://jobs.lever.co/other/2');
        if (firstInsert === true && secondInsert === false && dupCheck === true && freshCheck === false) {
            pass('appendPending/canonicalUrlIsDuplicate: PostgreSQL UNIQUE(canonical_url) is the sole dedup authority (INSERT...ON CONFLICT)');
        }
        else {
            fail(`dedup mismatch: firstInsert=${firstInsert} secondInsert=${secondInsert} dupCheck=${dupCheck} freshCheck=${freshCheck}`);
        }
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
// 10. buildQuery: trusted labels only, no broad labels by default ----------
{
    const cfg = defaultConfig();
    const query = buildQuery(cfg, ['Jobs/LinkedIn'], []);
    if (query.includes('label:"Jobs/LinkedIn"') && query.includes('label:"Jobs"') && query.includes('newer_than:7d') && !query.includes('category:promotions')) {
        pass('buildQuery combines resolved sublabels with configured labels and appends the default 7-day window, no broad-label leakage');
    }
    else {
        fail(`buildQuery = ${JSON.stringify(query)}`);
    }
}
// 10b. buildQuery: lookbackDays is config-driven, not hardcoded (INS-0001) -
{
    const cfg = defaultConfig();
    const query = buildQuery(cfg, ['Jobs/LinkedIn'], [], 14);
    if (query.includes('newer_than:14d') && !query.includes('newer_than:7d')) {
        pass('buildQuery honors an explicit lookbackDays argument instead of a hardcoded newer_than:7d');
    }
    else {
        fail(`buildQuery (lookbackDays=14) = ${JSON.stringify(query)}`);
    }
}
// 11. buildQuery: broad labels only apply when include_broad_labels is on --
{
    const cfg = defaultConfig();
    cfg.includeBroadLabels = true;
    const query = buildQuery(cfg, [], ['learned-domain.com']);
    if (query.includes('category:promotions') && query.includes('from:learned-domain.com')) {
        pass('buildQuery folds in broad labels + learned sender domains once include_broad_labels is enabled');
    }
    else {
        fail(`buildQuery (broad) = ${JSON.stringify(query)}`);
    }
}
// 11b. the query is a snapshot of the run's starting senders (Issue #184) ----
{
    const cfg = defaultConfig();
    cfg.includeBroadLabels = true;
    const senders = { 'late.com': { count_seen: 1, count_imported: 1, first_seen: '', last_seen: '' } };
    const thisRun = buildQuery(cfg, [], graduatedDomains(senders, 2));
    senders['late.com'].count_imported = 2;
    const nextRun = buildQuery(cfg, [], graduatedDomains(senders, 2));
    if (!thisRun.includes('from:late.com') && nextRun.includes('from:late.com')) {
        pass('a sender graduating during a run leaves that run\'s query unchanged and joins the next one');
    }
    else {
        fail(`snapshot: ${JSON.stringify({ thisRun, nextRun })}`);
    }
}
// 12. appendPending: inserts a well-formed Pending row -----------------------
{
    const dir = tmpDir();
    try {
        const pipelineFile = join(dir, 'pipeline.md');
        const inserted = await appendPending(pipelineFile, 'https://boards.greenhouse.io/acme/jobs/1', 'Acme', 'Engineer', 'LinkedIn');
        const dbPath = pipelineDbPathFor(pipelineFile);
        const conn = openPipelineStore(dbPath);
        const row = await pgStmt(conn, 'SELECT p.queue_state, p.title, ps.provider FROM postings p JOIN posting_sources ps ON ps.posting_id = p.id WHERE ps.canonical_url = ?').get('https://boards.greenhouse.io/acme/jobs/1');
        await conn.close();
        if (inserted === true && row?.queue_state === 'pending' && row?.title === 'Engineer' && row?.provider === 'gmail:LinkedIn') {
            pass('appendPending queues a pending posting with title and source provider, keyed by canonical_url');
        }
        else {
            fail(`appendPending wrote unexpected content: inserted=${inserted} row=${JSON.stringify(row)}`);
        }
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
// 12b. appendPending: also persists the structured postings model (ADR-0013) -
{
    const dir = tmpDir();
    try {
        const pipelineFile = join(dir, 'pipeline.md');
        const body = 'Acme is hiring a Senior Engineer. Apply at the link below.';
        const inserted = await appendPending(pipelineFile, 'https://boards.greenhouse.io/acme/jobs/2', 'Acme', 'Senior Engineer', 'LinkedIn', body);
        const dbPath = pipelineDbPathFor(pipelineFile);
        const conn = openPipelineStore(dbPath);
        const posting = await pgStmt(conn, `
      SELECT p.title, pf.description, ps.provider, snap.source_method, snap.payload, snap.capture_status
      FROM postings p
      JOIN posting_sources ps ON ps.posting_id = p.id
      JOIN posting_facts pf ON pf.posting_id = p.id
      JOIN posting_snapshots snap ON snap.posting_source_id = ps.id
      WHERE ps.canonical_url = ?
    `).get('https://boards.greenhouse.io/acme/jobs/2');
        await conn.close();
        if (inserted === true && posting?.title === 'Senior Engineer' && posting?.provider === 'gmail:LinkedIn'
            && posting?.source_method === 'email' && posting?.payload === body && posting?.capture_status === 'success') {
            pass('appendPending persists posting/source/snapshot(raw email body)/facts, not just a queue row');
        }
        else {
            fail(`appendPending structured capture mismatch: inserted=${inserted} posting=${JSON.stringify(posting)}`);
        }
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
// 14. guessCompanyTitle: JobLeads digest subjects don't fabricate a company -
{
    const [c1, t1] = guessCompanyTitle("Today's top job match for you — Software Engineer");
    const [c2, t2] = guessCompanyTitle('There are 5 new jobs matching your saved search for August 14: Senior Backend Engineer');
    if (c1 === '' && t1 === 'Software Engineer' && c2 === '' && t2 === 'Senior Backend Engineer') {
        pass('guessCompanyTitle recognizes JobLeads digest subjects and refuses to fabricate a company (regression for empty company/title bug)');
    }
    else {
        fail(`guessCompanyTitle digest parse: c1=${JSON.stringify(c1)} t1=${JSON.stringify(t1)} c2=${JSON.stringify(c2)} t2=${JSON.stringify(t2)}`);
    }
}
// 15. guessTitleFromUrl: JobLeads path slug fallback ------------------------
{
    const url = 'https://www.jobleads.com/us/job/software-engineer--new-york--e358eed09cc61ac8028268bf28ec42344?kuuid=0123456789abcdef0123456789abcdef';
    const title = guessTitleFromUrl(url);
    if (title === 'Software Engineer') {
        pass('guessTitleFromUrl extracts a readable title from a JobLeads job-URL path slug');
    }
    else {
        fail(`guessTitleFromUrl = ${JSON.stringify(title)}`);
    }
}
// 16. canonicalizeUrl: strips JobLeads/LinkedIn tracking params, keeps identity
{
    const a = 'https://www.jobleads.com/us/job/software-engineer--new-york--e358eed09cc61ac8028268bf28ec42344?kuuid=0123456789abcdef0123456789abcdef&view=for-you&rsemailid=11111111-1111-7111-8111-111111111111&utm_source=rr_settings&utm_medium=email&search_id=22222222-2222-4222-8222-222222222222&vector_distance=0.72626877&job_rank=1&m=00000000-0000-4000-8000-000000000001&u=10000000&t=id_1000000001';
    const b = 'https://www.jobleads.com/us/job/software-engineer--new-york--e358eed09cc61ac8028268bf28ec42344?kuuid=0123456789abcdef0123456789abcdef&utm_source=rr_settings&utm_medium=email&search_id=22222222-2222-4222-8222-222222222222&vector_distance=0.72626877&job_rank=1&m=00000000-0000-4000-8000-000000000002&u=10000000&t=id_1000000002';
    const ca = canonicalizeUrl(a);
    const cb = canonicalizeUrl(b);
    const notStripped = canonicalizeUrl('https://boards.greenhouse.io/acme/jobs/123?gh_jid=456&req=789');
    if (ca === cb && notStripped.includes('gh_jid=456') && notStripped.includes('req=789')) {
        pass('canonicalizeUrl strips JobLeads tracking params so two sends of the same job dedupe, without touching ATS identity query params');
    }
    else {
        fail(`canonicalizeUrl: ca=${ca} cb=${cb} notStripped=${notStripped}`);
    }
}
// 17. canonical_url dedup survives a re-sent JobLeads URL with different tracking params
{
    const dir = tmpDir();
    try {
        const pipelineFile = join(dir, 'pipeline.md');
        const first = 'https://www.jobleads.com/us/job/software-engineer--new-york--e358eed09cc61ac8028268bf28ec42344?kuuid=0123456789abcdef0123456789abcdef&view=for-you&m=00000000-0000-4000-8000-000000000001';
        await appendPending(pipelineFile, canonicalizeUrl(first), 'Acme', 'Software Engineer', 'JobLeads');
        const resend = 'https://www.jobleads.com/us/job/software-engineer--new-york--e358eed09cc61ac8028268bf28ec42344?kuuid=0123456789abcdef0123456789abcdef&m=00000000-0000-4000-8000-000000000002';
        const isDup = await canonicalUrlIsDuplicate(pipelineFile, canonicalizeUrl(resend));
        if (isDup) {
            pass('canonicalizeUrl + canonical_url UNIQUE constraint catch a re-sent JobLeads URL as a duplicate despite different tracking params');
        }
        else {
            fail(`resend URL not recognized as duplicate: canonicalizeUrl(resend)=${canonicalizeUrl(resend)}`);
        }
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
// 12c. appendPending: Gmail acts as a source-discovery sensor (registers a
// detected ATS board into the `sources` registry, migration v11) ----------
{
    const dir = tmpDir();
    try {
        const pipelineFile = join(dir, 'pipeline.md');
        const inserted = await appendPending(pipelineFile, 'https://job-boards.greenhouse.io/newco/jobs/3', 'NewCo', 'Staff Engineer', 'LinkedIn');
        const dbPath = pipelineDbPathFor(pipelineFile);
        const conn = openPipelineStore(dbPath);
        const src = await pgStmt(conn, `
      SELECT sources.provider, sources.discovery_method, companies.name AS companyName
      FROM sources JOIN companies ON companies.id = sources.company_id
      WHERE companies.name = ?
    `).get('NewCo');
        await conn.close();
        if (inserted === true && src?.provider === 'greenhouse' && src?.discovery_method === 'gmail') {
            pass('appendPending discovers and registers a new ATS source from the email link, provider=greenhouse');
        }
        else {
            fail(`appendPending did not register the discovered source: inserted=${inserted} src=${JSON.stringify(src)}`);
        }
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
// 13. learned-senders round-trip (file-based helpers, kept for callers that
//     still want a standalone JSON snapshot outside PostgreSQL test database) ---------
//     Checkpoint round-trip itself is covered by tests/gmail-intake-store.test.ts
//     against the live gmailIntakeStore cutover src/gmail-intake.ts now uses.
{
    const dir = tmpDir();
    try {
        const sendersFile = join(dir, 'senders.json');
        const emptySenders = loadLearnedSenders(sendersFile);
        saveLearnedSenders(sendersFile, { 'acme.com': { count_seen: 3, count_imported: 2, first_seen: 'd1', last_seen: 'd2' } });
        const reloadedSenders = loadLearnedSenders(sendersFile);
        if (Object.keys(emptySenders).length === 0 &&
            reloadedSenders['acme.com'].count_imported === 2) {
            pass('learned-senders file round-trips through load/save, defaulting to empty when absent');
        }
        else {
            fail(`senders round-trip mismatch: ${JSON.stringify({ reloadedSenders })}`);
        }
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
