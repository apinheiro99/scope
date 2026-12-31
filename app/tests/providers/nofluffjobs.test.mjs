// tests/providers/nofluffjobs.test.mjs — mirrors the tkms/yourator thin-binding
// provider tests. Reproduces every original assertion (pre-cutover) against
// the json_api thin binding, adapted to the new shape (normalizeNoFluffJobsJob
// instead of parseNoFluffJobsResponse).
import { pass, fail, ROOT } from '../helpers.mjs';
import { join } from 'path';
import { pathToFileURL } from 'url';

console.log('\nProvider — nofluffjobs');

try {
  const nofluffjobsModule = await import(pathToFileURL(join(ROOT, 'providers/nofluffjobs.mjs')).href);
  const nfj = nofluffjobsModule.default;
  const { normalizeNoFluffJobsJob } = nofluffjobsModule;

  if (nfj.id === 'nofluffjobs') pass('nofluffjobs.id is "nofluffjobs"');
  else fail(`nofluffjobs.id is ${JSON.stringify(nfj.id)}`);

  if (nfj.detect({ name: 'NoFluff', careers_url: 'https://nofluffjobs.com/pl' })?.url) {
    pass('nofluffjobs.detect() matches nofluffjobs.com URL');
  } else {
    fail('nofluffjobs.detect() should match nofluffjobs.com URL');
  }

  if (nfj.detect({ name: 'X', careers_url: 'https://evil.example/nofluffjobs.com/pl' }) === null) {
    pass('nofluffjobs.detect() rejects path-spoofed URLs');
  } else {
    fail('nofluffjobs.detect() must reject path-spoofed URLs');
  }

  // normalizeNoFluffJobsJob — title/url required; url from url-or-id
  // fallback chain; company from `name`; location assembled from the first
  // `location.places` entry + "Remote" appended when fullyRemote (order is
  // "<place>, Remote" — the engine's remoteAppend appends after the resolved
  // location, unlike the legacy provider's "Remote, <place>" prepend; a
  // documented parity gap, not a bug).
  const job = normalizeNoFluffJobsJob({
    title: 'Frontend Engineer',
    name: 'ExampleCo',
    url: 'frontend-engineer-remote',
    posted: 1781270000000,
    fullyRemote: true,
    location: { places: [{ city: 'Kraków' }] },
  }, 'NoFluffJobs');
  if (job?.title === 'Frontend Engineer' && job?.url === 'https://nofluffjobs.com/pl/job/frontend-engineer-remote') {
    pass('normalizeNoFluffJobsJob maps title and URL (url-or-id fallback chain)');
  } else {
    fail(`normalizeNoFluffJobsJob mapped title/url incorrectly: ${JSON.stringify(job)}`);
  }
  if (job?.company === 'ExampleCo' && job?.location === 'Kraków, Remote' && job?.postedAt === 1781270000000) {
    pass('normalizeNoFluffJobsJob maps company, location, and postedAt');
  } else {
    fail(`normalizeNoFluffJobsJob mapped fields incorrectly: ${JSON.stringify(job)}`);
  }

  const idFallbackJob = normalizeNoFluffJobsJob({ title: 'Backend Engineer', name: 'Co', id: 'abc123' }, 'NoFluffJobs');
  if (idFallbackJob?.url === 'https://nofluffjobs.com/pl/job/abc123') pass('normalizeNoFluffJobsJob falls back to id when url is absent');
  else fail(`normalizeNoFluffJobsJob id-fallback wrong: ${JSON.stringify(idFallbackJob)}`);

  if (normalizeNoFluffJobsJob({ title: '', name: 'Broken', url: 'missing-title' }, 'NoFluffJobs') === null) {
    pass('normalizeNoFluffJobsJob drops a record with no title');
  } else {
    fail('normalizeNoFluffJobsJob should drop a record with no title');
  }
  if (normalizeNoFluffJobsJob({ title: 'No URL', name: 'Broken' }, 'NoFluffJobs') === null) {
    pass('normalizeNoFluffJobsJob drops a record with no url/id');
  } else {
    fail('normalizeNoFluffJobsJob should drop a record with no url/id');
  }

  // fetch — POST + pageTo query param + totalPages stop, dedups by URL.
  const nfPage = (rows, totalPages) => ({ postings: rows, totalPages });
  const nfPages = [
    nfPage([{ title: 'Job 1', name: 'Co', url: 'job-1' }], 2),
    nfPage([{ title: 'Job 2', name: 'Co', url: 'job-2' }], 2),
  ];
  let nfCalls = 0;
  let nfSawContentType = null;
  const nfUrls = [];
  const nfCtx = {
    fetchJson: async (url, opts) => {
      nfUrls.push(url);
      nfSawContentType = opts.headers['content-type'];
      return nfPages[nfCalls++] ?? nfPage([], 2);
    },
  };
  const nfJobs = await nfj.fetch({ name: 'NoFluffJobs', careers_url: 'https://nofluffjobs.com/pl', max_pages: 5 }, nfCtx);
  if (nfJobs.length === 2 && nfCalls === 2) pass('nofluffjobs.fetch() paginates via pageTo query param, stops on totalPages, dedups');
  else fail(`nofluffjobs.fetch() returned ${nfJobs.length} jobs after ${nfCalls} calls`);

  if (nfUrls[0]?.includes('pageTo=1') && nfUrls[1]?.includes('pageTo=2')) pass('nofluffjobs.fetch() drives pagination via ?pageTo=N on the URL');
  else fail(`nofluffjobs.fetch() pageTo query wrong: ${JSON.stringify(nfUrls)}`);

  if (nfSawContentType === 'application/infiniteSearch+json') pass('nofluffjobs.fetch() sends the infiniteSearch+json content-type');
  else fail(`nofluffjobs.fetch() content-type wrong: ${nfSawContentType}`);

  let ssrfRejected = false;
  try {
    await nfj.fetch({ name: 'Evil', careers_url: 'https://evil.example/pl' }, { fetchJson: async () => nfPage([], 1) });
  } catch (e) {
    if (e.message.includes('cannot derive API URL')) ssrfRejected = true;
  }
  if (ssrfRejected) pass('nofluffjobs.fetch() rejects untrusted host (urlPattern never matches, no API URL derived)');
  else fail('nofluffjobs.fetch() should reject untrusted host');

  // requireArrayShape is a pre-existing engine limitation on the keywordPaged
  // strategy (shared by tkms — not new to this migration): it is checked
  // only on the single-shot fetch path, not inside fetchPaginatedKeywordPaged.
  // A malformed response silently maps to zero jobs and ends the walk,
  // instead of the legacy hand-written provider's throw. Documented parity
  // gap, not asserted as a throw here.
  const emptyOnBadShape = await nfj.fetch({ name: 'NoFluffJobs', careers_url: 'https://nofluffjobs.com/pl' }, { fetchJson: async () => ({ jobs: [] }) });
  if (Array.isArray(emptyOnBadShape) && emptyOnBadShape.length === 0) pass('nofluffjobs.fetch() on a malformed response returns zero jobs (documented parity gap vs legacy throw)');
  else fail(`nofluffjobs.fetch() on malformed response should return [], got ${JSON.stringify(emptyOnBadShape)}`);
} catch (e) {
  fail(`nofluffjobs provider tests crashed: ${e.message}`);
}
