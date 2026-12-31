// tests/ats-descriptions.test.ts — Taiga SCOPE Story #272 (Issue #253). Descriptions that a provider's list response
// ALREADY carries must reach posting_facts.description: Ashby ships descriptionPlain for every job and Amazon's
// search.json ships description; both used to be dropped by the provider mapping. Provider payloads below have the
// field names of the real responses (probed read-only on 2026-10-11: Ashby job-board 19/19 jobs with descriptionPlain,
// 3.7 KB each; amazon.jobs search.json description 3 KB). Throw-away database, no network.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pass, fail, rmSync, ROOT } from './helpers.mjs';
import { pathToFileURL } from 'node:url';
import { DbDriver } from '../src/db/driver.ts';
import { enrichPosting } from '../src/posting-enrichment.ts';

const check = (ok: boolean, what: string, detail?: unknown) => (ok ? pass(what) : fail(`${what}${detail === undefined ? '' : ` - ${JSON.stringify(detail)}`}`));
const imp = (p: string) => import(pathToFileURL(join(ROOT, p)).href);
const dir = mkdtempSync(join(tmpdir(), 'scope-ats-desc-'));

try {
  console.log('\nProvider descriptions reach the facts (Story #272)');
  const ashby = (await imp('providers/ashby.ts')).default;
  const DESC = 'We are looking for a Senior Backend Engineer to build real-time pricing services. '.repeat(8);
  const board = {
    jobs: [
      { id: 'a1', title: 'Senior Backend Engineer', location: 'Remote', jobUrl: 'https://jobs.ashbyhq.com/acme/0b8c3e0a-6f0c-4d3a-9a5e-1d2f3a4b5c6d', publishedAt: '2026-10-01T00:00:00.000Z', descriptionHtml: `<p>${DESC}</p>`, descriptionPlain: `  ${DESC}  ` },
      { id: 'a2', title: 'Data Engineer', location: 'NYC', jobUrl: 'https://jobs.ashbyhq.com/acme/1b8c3e0a-6f0c-4d3a-9a5e-1d2f3a4b5c6d', descriptionHtml: '<p>x</p>', descriptionPlain: '   ' },
      { id: 'a3', title: 'SRE', location: 'EU', jobUrl: 'https://jobs.ashbyhq.com/acme/2b8c3e0a-6f0c-4d3a-9a5e-1d2f3a4b5c6d' },
    ],
  };
  const offers = await ashby.fetch({ name: 'Acme', careers_url: 'https://jobs.ashbyhq.com/acme' }, { fetchJson: async () => board });
  check(offers[0].description === DESC.trim() && offers[0].title === 'Senior Backend Engineer', 'Ashby: descriptionPlain is mapped (trimmed) onto the offer', offers[0]?.description?.length);
  check(!('description' in offers[1]) && !('description' in offers[2]), 'Ashby: a blank or missing description adds no field (no empty text)');

  const { parseAmazonResponse } = await imp('providers/amazon.ts');
  const amazon = parseAmazonResponse({ jobs: [{ title: 'SDE', job_path: '/en/jobs/222/sde', normalized_location: 'Berlin, DEU', posted_date: 'June 29, 2026', description: 'Amazon builds services at scale. '.repeat(10) }, { title: 'No description', job_path: '/en/jobs/333/x', normalized_location: 'X' }], }, 'Amazon');
  check(typeof amazon[0].description === 'string' && amazon[0].description.startsWith('Amazon builds services') && !amazon[1].description, 'Amazon: search.json description is mapped; a job without one stays without');

  const db = new DbDriver(join(dir, 'desc.db'));
  const n = async (sql: string) => Number((await db.query<{ n: number }>(sql))[0].n);
  for (const o of offers) {
    await enrichPosting(db, { origin: 'ats', url: o.url, provider: 'ashby-api', company: o.company, title: o.title, location: o.location, description: o.description ?? null, snapshot: { contentType: o.description ? 'text/plain' : 'application/json', sourceMethod: 'ats-api', payload: o.description || JSON.stringify(o), captureStatus: 'success' } });
  }
  check(await n('SELECT COUNT(*) AS n FROM postings') === 3 && await n('SELECT COUNT(*) AS n FROM posting_facts WHERE LENGTH(COALESCE(description, \'\')) > 200') === 1, 'persisted: the description of the one job that has it lands in posting_facts.description (1 of 3, honestly)');
  await db.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
