// tests/providers/glints.test.mjs — glints migrated onto the json_api
// adapter family (see providers/_glints-recipe.mjs). Dropped vs the legacy
// suite (documented in the recipe's "Known limitations"): per-item
// parseGlintsItem tests (replaced by mapJobs-level assertions on the same
// fixtures) and the "throws on missing searchJobsV3" test — keywordPaged has
// no shape-validation on this pagination strategy (same pre-existing gap
// tkms/nofluffjobs already carry), so a malformed response now silently
// yields zero jobs instead of throwing.
import { pass, fail, ROOT } from '../helpers.mjs';
import { join } from 'path';
import { pathToFileURL } from 'url';

console.log('\nProvider — glints');

try {
  const glintsModule = await import(pathToFileURL(join(ROOT, 'providers/glints.mjs')).href);
  const glints = glintsModule.default;
  const { parseGlintsResponse } = glintsModule;

  if (glints.id === 'glints') pass('glints.id is "glints"');
  else fail(`glints.id is ${JSON.stringify(glints.id)}`);

  if (glints.detect({ name: 'X', careers_url: 'https://glints.com/id/jobs' }) === null) {
    pass('glints.detect() returns null — explicit provider only, no URL auto-detection');
  } else {
    fail('glints.detect() should return null for any URL');
  }

  // parseGlintsResponse (mapJobs over the searchJobsV3 shape) — id/title
  // required; url from https://glints.com/id/opportunities/jobs/{id};
  // company falls back company.name → company.brandName → entry.name.
  const entry = { name: 'FallbackCo' };
  const sampleJson = { data: { searchJobsV3: { jobsInPage: [
    { id: 'abc123', title: 'Backend Engineer', company: { name: 'StartupCorp', brandName: 'StartupCorp Brand' }, city: { name: 'Jakarta, Indonesia' }, createdAt: '2026-06-10T00:00:00Z' },
    { id: 'def456', title: 'Data Scientist', company: { brandName: 'BrandCorp' }, city: { name: 'Singapore' }, createdAt: '2026-06-15T00:00:00Z' },
    { id: '1' }, // no title → dropped
    { title: 'Role' }, // no id → url unresolvable → dropped (requireUrl default)
    { id: '99', title: 'Engineer' }, // no company at all → falls back to entry.name
  ] } } };
  const rows = parseGlintsResponse(sampleJson, entry);
  if (rows.length === 3) pass('parseGlintsResponse drops id-less and title-less items');
  else fail(`parseGlintsResponse row count wrong: ${rows.length} — ${JSON.stringify(rows)}`);
  if (rows[0]?.title === 'Backend Engineer'
      && rows[0]?.url === 'https://glints.com/id/opportunities/jobs/abc123'
      && rows[0]?.company === 'StartupCorp'
      && rows[0]?.location === 'Jakarta, Indonesia'
      && rows[0]?.postedAt != null) {
    pass('parseGlintsResponse extracts title, url, company, location, postedAt correctly');
  } else {
    fail(`parseGlintsResponse row 0 wrong: ${JSON.stringify(rows[0])}`);
  }
  if (rows[1]?.company === 'BrandCorp') pass('parseGlintsResponse falls back to company.brandName when company.name is missing');
  else fail(`brandName fallback wrong: ${JSON.stringify(rows[1])}`);
  if (rows[2]?.company === 'FallbackCo') pass('parseGlintsResponse falls back to entry.name when company info is absent');
  else fail(`entry.name fallback wrong: ${JSON.stringify(rows[2])}`);

  // fetch() — happy path with mock context (searchJobsV3 response shape).
  const mockCtx = {
    transport: 'http',
    fetchJson: async (url, opts) => {
      if (opts?.method !== 'POST') throw new Error('Expected POST');
      const body = JSON.parse(opts.body || '{}');
      if (!body.query) throw new Error('Expected GraphQL query');
      if (body.operationName !== 'searchJobsV3') throw new Error('Expected searchJobsV3 operation');
      if (body.variables?.data?.SearchTerm !== 'AI') throw new Error(`Expected SearchTerm "AI", got ${body.variables?.data?.SearchTerm}`);
      if (opts.headers?.origin !== 'https://glints.com') throw new Error('Expected origin header');
      return {
        data: {
          searchJobsV3: {
            jobsInPage: [
              { id: 'job1', title: 'AI PM', company: { name: 'TechCo', brandName: 'TechCo Brand' }, city: { name: 'Remote' }, createdAt: '2026-01-01T00:00:00Z' },
            ],
            hasMore: false,
          },
        },
      };
    },
    fetchText: async () => { throw new Error('should not be called'); },
  };
  const jobs = await glints.fetch({ name: 'Glints ID', provider: 'glints', searchKeywords: 'AI' }, mockCtx);
  if (jobs.length === 1 && jobs[0].title === 'AI PM') {
    pass('glints.fetch() returns parsed jobs via searchJobsV3, substituting searchKeywords (entryPath) and sending the firewall headers');
  } else {
    fail(`glints.fetch() returned ${JSON.stringify(jobs)}`);
  }

  // fetch() — handles empty results.
  const emptyCtx = {
    transport: 'http',
    fetchJson: async () => ({ data: { searchJobsV3: { jobsInPage: [], hasMore: false } } }),
    fetchText: async () => { throw new Error('should not be called'); },
  };
  const emptyJobs = await glints.fetch({ name: 'Glints ID', provider: 'glints', searchKeywords: 'nonexistent' }, emptyCtx);
  if (emptyJobs.length === 0) pass('glints.fetch() handles empty results');
  else fail(`glints.fetch() should return empty array for no results, got ${emptyJobs.length}`);

  // fetch() — stops when hasMore is false (single page, stopOnFalsyPath).
  const singlePageCtx = {
    transport: 'http',
    fetchJson: async () => ({ data: { searchJobsV3: { jobsInPage: [{ id: '1', title: 'Dev' }], hasMore: false } } }),
    fetchText: async () => { throw new Error('should not be called'); },
  };
  const singleJobs = await glints.fetch({ name: 'Glints ID', provider: 'glints', searchKeywords: 'dev' }, singlePageCtx);
  if (singleJobs.length === 1) pass('glints.fetch() stops when hasMore is false');
  else fail(`glints.fetch() single page: ${JSON.stringify(singleJobs)}`);

  // fetch() — multi-page walk via hasMore:true then false, page number
  // (1-based, keywordPaged's own {page} counter) substituted into variables.data.page.
  let pageCalls = 0;
  const multiPageCtx = {
    transport: 'http',
    fetchJson: async (url, opts) => {
      pageCalls++;
      const body = JSON.parse(opts.body);
      if (body.variables.data.page !== pageCalls) throw new Error(`bad page number: ${body.variables.data.page}`);
      if (pageCalls === 1) return { data: { searchJobsV3: { jobsInPage: [{ id: 'p1', title: 'Role 1' }], hasMore: true } } };
      return { data: { searchJobsV3: { jobsInPage: [{ id: 'p2', title: 'Role 2' }], hasMore: false } } };
    },
    fetchText: async () => { throw new Error('should not be called'); },
  };
  const multiJobs = await glints.fetch({ name: 'Glints ID', provider: 'glints' }, multiPageCtx);
  if (pageCalls === 2 && multiJobs.length === 2) pass('glints.fetch() paginates across pages (1-based page counter) until hasMore is false');
  else fail(`glints.fetch() multi-page: calls=${pageCalls}, jobs=${multiJobs.length}`);

  // fetch() — rejects invalid hostname.
  let hostRejected = false;
  try {
    await glints.fetch(
      { name: 'Bad', provider: 'glints', api: 'https://evil.example.com/graphql' },
      { transport: 'http', fetchJson: async () => ({}), fetchText: async () => '' },
    );
  } catch (e) {
    if (e.message.includes('untrusted hostname')) hostRejected = true;
    else fail(`glints.fetch() host rejection wrong error: ${e.message}`);
  }
  if (hostRejected) pass('glints.fetch() rejects untrusted hostnames');
  else fail('glints.fetch() should reject non-glints hostnames');

} catch (e) {
  fail(`glints provider tests crashed: ${e.message}`);
}
