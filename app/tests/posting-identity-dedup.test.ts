// tests/posting-identity-dedup.test.ts — Taiga SCOPE Story #271 (Issue #245; PO rule "operational deduplication
// versus historical cleanup"). New collections of one proven requisition share ONE canonical posting (sources and
// snapshots are ADDED, provenance kept); distinct opportunities are never merged by similarity; rows already in the
// database are never rewritten. Throw-away database only.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync } from './helpers.mjs';
import { DbDriver } from '../src/db/driver.ts';
import { canonicalizePostingUrl, jobIdentity, workdayTitlesCompatible } from '../src/posting-identity.ts';
import { enrichPosting, type PostingEnrichmentInput } from '../src/posting-enrichment.ts';

const check = (ok: boolean, what: string, detail?: unknown) => (ok ? pass(what) : fail(`${what}${detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`));
const dir = mkdtempSync(join(tmpdir(), 'scope-identity-dedup-'));
const WD = 'https://boeing.wd1.myworkdayjobs.com';
const wd = (site: string, loc: string, req: string) => `${WD}/${site}/job/${loc}/Experienced-Simulation-Software-Engineer---Training-Systems_${req}`;

const base = (over: Partial<PostingEnrichmentInput>): PostingEnrichmentInput => ({
  origin: 'ats', url: wd('external_careers', 'USA---Hazelwood-MO', 'JR2026521191-1'), provider: 'workday-full', company: 'Boeing', title: 'Experienced Simulation Software Engineer',
  snapshot: { contentType: 'application/json', sourceMethod: 'api', payload: '{}', captureStatus: 'success' }, ...over,
});

try {
  console.log('\nJob identity (Story #271)');
  check(jobIdentity(wd('external_careers', 'USA---Hazelwood-MO', 'JR2026521191-1'))?.key === jobIdentity(wd('external_subsidiary', 'USA---Hazelwood-MO', 'JR2026521191'))?.key, 'Workday: the same requisition and location through two career sites (and the -1 variant suffix) is one identity');
  check(jobIdentity(wd('external', 'USA---Hazelwood-MO', 'JR2026521191')) !== null && jobIdentity(wd('external', 'USA---Hazelwood-MO', 'JR2026521191'))!.key === jobIdentity(wd('external', 'USA---Tukwila-WA', 'JR2026521191'))!.key, 'Workday: the same requisition in another LOCATION is the same opportunity (the location slug is not identity, Issue #355)');
  const alto = (loc: string) => `https://alto.wd1.myworkdayjobs.com/fuzehealthcareersite/job/${loc}/Staff-Software-Engineer_R201098-1`;
  check(jobIdentity(alto('Remote---California'))?.key === jobIdentity(alto('Remote---Texas'))?.key, 'A. Workday: R201098-1 under Remote---California and Remote---Texas is one identity');
  check(jobIdentity(alto('Remote---Texas'))!.key !== jobIdentity(alto('Remote---Texas').replace('R201098-1', 'R201099-1'))!.key, 'C. Workday: a different requisition id stays a different identity even with the same location and title');
  check(jobIdentity(alto('Remote---Texas') + '?utm_source=x&source=LinkedIn')?.key === jobIdentity(alto('Remote---Texas'))?.key && canonicalizePostingUrl(alto('Remote---Texas') + '?utm_source=x#apply') === alto('Remote---Texas'), 'D. Workday: tracking noise in the URL changes neither the identity nor the canonical URL');
  check(workdayTitlesCompatible('Staff Software Engineer', 'staff  software engineer') && workdayTitlesCompatible('Staff Software Engineer', null) && !workdayTitlesCompatible('Staff Software Engineer', 'Senior Product Designer'), 'B. Workday title guard: same words are compatible, an unknown title contradicts nothing, a different role is a conflict');
  const bonterra = (req: string) => `https://bonterra.wd1.myworkdayjobs.com/en-US/careers/job/Remote-United-States/Engineer_${req}`;
  check(jobIdentity(bonterra('R2026-0123'))!.key !== jobIdentity(bonterra('R2026-0456'))!.key && jobIdentity(bonterra('R2026-0123'))!.key.includes('R2026-0123'), 'Workday: a hyphenated requisition id (R2026-0123 vs R2026-0456) is part of the identity, not an instance suffix');
  check(jobIdentity(bonterra('R94615-1'))!.key === jobIdentity(bonterra('R94615'))!.key && jobIdentity(wd('external', 'Loc', '1209447'))!.key.endsWith(':1209447'), 'Workday: a one-digit instance suffix is dropped; a numeric requisition id is kept whole');
  check(jobIdentity('https://boards.greenhouse.io/acme/jobs/123?gh_src=x')?.key === jobIdentity('https://job-boards.greenhouse.io/Acme/jobs/123')?.key && jobIdentity('https://job-boards.greenhouse.io/acme/jobs/124')?.key !== jobIdentity('https://job-boards.greenhouse.io/acme/jobs/123')?.key, 'Greenhouse: boards. and job-boards. hosts are one identity; another job id is another');
  check(jobIdentity('https://www.linkedin.com/comm/jobs/view/4441921996/')?.key === jobIdentity('https://www.linkedin.com/jobs/view/senior-engineer-at-acme-4441921996')?.key, 'LinkedIn: the comm/ form and the slug form of one job id are one identity');
  check(jobIdentity('https://jobs.ashbyhq.com/acme/0b8c3e0a-6f0c-4d3a-9a5e-1d2f3a4b5c6d')?.key === jobIdentity('https://jobs.ashbyhq.com/ACME/0B8C3E0A-6F0C-4D3A-9A5E-1D2F3A4B5C6D')?.key, 'Ashby: slug and uuid are case-insensitive');
  check(jobIdentity('https://example.com/jobs/senior-engineer') === null && jobIdentity('https://kochdavisjobs.com/job?payload=abc') === null && jobIdentity('not a url') === null, 'a URL that does not prove a job has no identity (never invented)');
  check(canonicalizePostingUrl('~~https://boards.greenhouse.io/acme/jobs/1~~') === 'https://boards.greenhouse.io/acme/jobs/1', 'the legacy ~~ strike-through wrapping is not part of a URL (Issue #245)');

  console.log('\nOperational deduplication on a throw-away database');
  const db = new DbDriver(join(dir, 'dedup.db'));
  const n = async (sql: string) => Number((await db.query<{ n: number }>(sql))[0].n);
  const postings = () => n('SELECT COUNT(*) AS n FROM postings');
  const sources = () => n('SELECT COUNT(*) AS n FROM posting_sources');

  const a = await enrichPosting(db, base({}));
  check(a.outcome === 'created' && await postings() === 1, 'first sighting creates the posting');
  const b = await enrichPosting(db, base({ url: wd('external_subsidiary', 'USA---Hazelwood-MO', 'JR2026521191') }));
  check(b.outcome === 'merged' && b.postingId === a.postingId && b.detail?.via === 'job_identity' && await postings() === 1 && await sources() === 2, 'the same requisition through the other career site MERGES into that posting and adds a source', b);
  const c = await enrichPosting(db, base({}));
  const d = await enrichPosting(db, base({ url: wd('external_subsidiary', 'USA---Hazelwood-MO', 'JR2026521191') }));
  check(c.outcome === 'duplicate' && d.outcome === 'duplicate' && await postings() === 1 && await sources() === 2, 'collecting both again changes nothing (idempotent)');
  const e = await enrichPosting(db, base({ url: wd('external_careers', 'USA---Tukwila-WA', 'JR2026521191-1') }));
  check(e.outcome === 'merged' && e.postingId === a.postingId && await postings() === 1 && await sources() === 3, 'the same requisition published for another city MERGES into the posting as one more source (no second posting)', e);
  check((await db.query<{ canonical_url: string }>('SELECT canonical_url FROM posting_sources WHERE posting_id = ?', [a.postingId])).filter((r) => /Tukwila|Hazelwood/.test(r.canonical_url)).length === 3, 'F. both locations stay visible as distinct source URLs of the one posting');
  const conflict = await enrichPosting(db, base({ url: wd('external_careers', 'USA---Everett-WA', 'JR2026521191'), title: 'Senior Product Designer' }));
  check(conflict.outcome === 'ambiguous' && conflict.detail?.reason === 'identity_conflict_title' && await postings() === 1 && await sources() === 3, 'B. the same requisition with a materially different title is an identity conflict: nothing is merged, nothing is written', conflict);
  const other = await enrichPosting(db, base({ url: wd('external_careers', 'USA---Hazelwood-MO', 'JR2026529999-1') }));
  check(other.outcome === 'created' && await postings() === 2, 'C. the same title, company and location with another requisition id is a distinct posting');
  // E. the second sighting carries no provider job id, only the requisition in its URL
  const noId = await enrichPosting(db, base({ url: wd('external_careers', 'USA---Renton-WA', 'JR2026521191-1'), provider: 'workday-full' }));
  check(noId.outcome === 'merged' && noId.postingId === a.postingId, 'E. a sighting without source_job_id still lands on the posting through the requisition in its URL', noId);

  // two origins, two providers, hosts that differ
  const g1 = await enrichPosting(db, base({ url: 'https://boards.greenhouse.io/acme/jobs/700', provider: 'greenhouse-api', company: 'Acme', title: 'Data Engineer' }));
  const g2 = await enrichPosting(db, base({ url: 'https://job-boards.greenhouse.io/acme/jobs/700?gh_src=abc', provider: 'greenhouse-full', company: 'Acme', title: 'Data Engineer' }));
  check(g2.outcome === 'merged' && g2.postingId === g1.postingId, 'the same Greenhouse job found by two scanners on two hosts is one posting, two sources', g2);
  const li1 = await enrichPosting(db, base({ origin: 'email', url: 'https://www.linkedin.com/comm/jobs/view/4441921996/', provider: 'gmail:LinkedIn Job Alerts', company: 'Scale AI', title: 'AI Advisory Consultant' }));
  const li2 = await enrichPosting(db, base({ origin: 'email', url: 'https://www.linkedin.com/jobs/view/ai-advisory-consultant-at-scale-ai-4441921996', provider: 'gmail:LinkedIn', company: 'Scale AI', title: 'AI Advisory Consultant' }));
  check(li2.outcome === 'merged' && li2.postingId === li1.postingId, 'a LinkedIn job arriving in two e-mail forms is one posting', li2);

  // same title and company, different job ids: NEVER merged
  const before = await postings();
  const t1 = await enrichPosting(db, base({ url: 'https://boards.greenhouse.io/hpe/jobs/9001', provider: 'greenhouse-api', company: 'HPE', title: 'Senior AI Engineer Developer' }));
  const t2 = await enrichPosting(db, base({ url: 'https://boards.greenhouse.io/hpe/jobs/9002', provider: 'greenhouse-api', company: 'HPE', title: 'Senior AI Engineer Developer' }));
  check(t1.outcome === 'created' && t2.outcome === 'created' && await postings() === before + 2, 'two jobs with the SAME company and title but different ids stay two postings');
  const t3 = await enrichPosting(db, base({ origin: 'email', url: 'https://example.org/careers/xyz', provider: 'gmail:Jobs', company: 'HPE', title: 'Senior AI Engineer Developer' }));
  check(t3.outcome === 'created' && await postings() === before + 3, 'an e-mail posting with the same company and title but no proven identity is not merged into an ATS one');

  // the legacy ~~ row is recognised without being rewritten
  const legacy = await enrichPosting(db, base({ url: 'https://boards.greenhouse.io/confluent/jobs/5555', provider: 'legacy-pipeline', company: 'Confluent', title: 'Staff Engineer' }));
  await db.exec("UPDATE posting_sources SET canonical_url = '~~https://boards.greenhouse.io/confluent/jobs/5555~~' WHERE id = ?", [legacy.sourceId]);
  const fresh = await enrichPosting(db, base({ url: 'https://boards.greenhouse.io/confluent/jobs/5555', provider: 'greenhouse-api', company: 'Confluent', title: 'Staff Engineer' }));
  check(fresh.outcome === 'merged' && fresh.postingId === legacy.postingId, 'a new collection of a job whose old row keeps the ~~ prefix attaches to that posting', fresh);
  check((await db.query<{ canonical_url: string }>('SELECT canonical_url FROM posting_sources WHERE id = ?', [legacy.sourceId]))[0].canonical_url.startsWith('~~'), 'the historical row itself is NOT rewritten');

  // history that is already duplicated: exact URLs keep working, a new variant is reported ambiguous, never guessed
  const h1 = await enrichPosting(db, base({ url: 'https://jobs.lever.co/acme/aaaaaaaa-0000-4000-8000-000000000001', provider: 'lever-api', company: 'Acme', title: 'SRE' }));
  const hdup = await db.query<{ id: number }>("INSERT INTO postings (company_id, title, created_at, updated_at) VALUES (NULL, 'SRE', '2026-10-14T00:00:00.000Z', '2026-10-14T00:00:00.000Z') RETURNING id");
  await db.exec("INSERT INTO posting_sources (posting_id, provider, canonical_url, first_seen_at, last_seen_at) VALUES (?, 'lever-full', 'https://jobs.lever.co/ACME/AAAAAAAA-0000-4000-8000-000000000001/apply', '2026-10-14T00:00:00.000Z', '2026-10-14T00:00:00.000Z')", [hdup[0].id]);
  const exact = await enrichPosting(db, base({ url: 'https://jobs.lever.co/acme/aaaaaaaa-0000-4000-8000-000000000001', provider: 'lever-api', company: 'Acme', title: 'SRE' }));
  check(exact.outcome === 'duplicate' && exact.postingId === h1.postingId, 'a re-scan of one of two historical duplicates still resolves by its exact URL', exact);
  const pBefore = await postings(); const sBefore = await sources();
  const variant = await enrichPosting(db, base({ url: 'https://jobs.lever.co/acme/aaaaaaaa-0000-4000-8000-000000000001?lever-source=x', provider: 'lever-full', company: 'Acme', title: 'SRE' }));
  check(variant.outcome === 'ambiguous' && await postings() === pBefore && await sources() === sBefore, 'a new URL form matching TWO historical duplicates is reported ambiguous and writes nothing', variant);

  // blocked links never use the identity
  const blocked = await enrichPosting(db, base({ origin: 'email', url: 'https://www.linkedin.com/jobs/view/4441921996', provider: 'gmail:X', resolution: { status: 'http_429', class: 'blocked' } }));
  check(blocked.outcome !== 'merged', 'a blocked link never merges by job identity (a blocked answer proves nothing)', blocked.outcome);
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
