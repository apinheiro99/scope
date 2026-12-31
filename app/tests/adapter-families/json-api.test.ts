/**
 * json-api.test.mjs — proves the json_api adapter family engine reproduces
 * greenhouse.mjs and lever.mjs behavior from pure recipe data (no code diff
 * between providers), using real fixture-shaped payloads from each API.
 *
 * Run: node adapter-families/json-api.test.mjs
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveApiUrl, fetchJsonApi, mapJobs, redactUrl } from '../../adapter-families/json-api.mjs';

const GREENHOUSE_RECIPE = {
  allowedHosts: ['boards-api.greenhouse.io', 'boards.greenhouse.io', 'job-boards.greenhouse.io', 'job-boards.eu.greenhouse.io'],
  urlPattern: {
    regex: '(?:job-)?boards(?:\\.eu)?\\.greenhouse\\.io/([^/?#]+)',
    template: 'https://boards-api.greenhouse.io/v1/boards/{1}/jobs',
  },
  arrayPath: 'jobs',
  fields: { title: 'title', url: 'absolute_url', location: 'location.name', postedAt: 'first_published' },
};

const LEVER_RECIPE = {
  allowedHosts: ['api.lever.co', 'api.eu.lever.co'],
  urlPattern: {
    regex: '^https://jobs\\.((?:eu\\.)?lever\\.co)/([^/]+)',
    template: 'https://api.{1}/v0/postings/{2}',
  },
  arrayPath: '',
  requireUrl: false,
  postedAtNumericOnly: true,
  fields: { title: 'text', url: 'hostedUrl', location: 'categories.location', locationList: 'categories.allLocations', postedAt: 'createdAt' },
  passthroughFields: { description: 'descriptionPlain' },
};

const RECRUITEE_RECIPE = {
  hostPattern: '^[a-z0-9][a-z0-9-]*\\.recruitee\\.com$',
  urlPattern: {
    regex: '^https://([a-z0-9][a-z0-9-]*\\.recruitee\\.com)/',
    template: 'https://{1}/api/offers/',
  },
  arrayPath: 'offers',
  requireUrl: false,
  fields: { title: 'title', url: 'careers_url', location: 'location' },
};

const GREENHOUSE_RECIPE_WITH_ENRICHMENT = {
  ...GREENHOUSE_RECIPE,
  secondaryEnrichment: {
    replaceSegment: 'jobs',
    urlSuffix: '/offices',
    triggerFieldTest: 'workModelOnly',
    walkArrayPath: 'offices',
    childListPath: 'departments',
    leafListPath: 'jobs',
    leafIdField: 'id',
    nodeNameField: 'name',
    childrenField: 'children',
  },
};

test('json_api: greenhouse recipe derives the same API URL as the legacy provider', () => {
  const entry = { careers_url: 'https://boards.greenhouse.io/acme', name: 'Acme' };
  assert.equal(resolveApiUrl(entry, GREENHOUSE_RECIPE), 'https://boards-api.greenhouse.io/v1/boards/acme/jobs');
});

test('json_api: greenhouse recipe handles the job-boards.eu host variant', () => {
  const entry = { careers_url: 'https://job-boards.eu.greenhouse.io/acme', name: 'Acme' };
  assert.equal(resolveApiUrl(entry, GREENHOUSE_RECIPE), 'https://boards-api.greenhouse.io/v1/boards/acme/jobs');
});

test('json_api: explicit entry.api wins over derivation (mirrors legacy precedence)', () => {
  const entry = { api: 'https://boards-api.greenhouse.io/v1/boards/pinned/jobs', careers_url: 'https://boards.greenhouse.io/other', name: 'Acme' };
  assert.equal(resolveApiUrl(entry, GREENHOUSE_RECIPE), 'https://boards-api.greenhouse.io/v1/boards/pinned/jobs');
});

test('json_api: untrusted host is rejected (SSRF guard preserved)', () => {
  const entry = { api: 'https://evil.example.com/jobs', name: 'Acme' };
  assert.throws(() => resolveApiUrl(entry, GREENHOUSE_RECIPE), /untrusted hostname/);
});

test('json_api: greenhouse recipe maps fields identically to greenhouse.mjs', async () => {
  const entry = { careers_url: 'https://boards.greenhouse.io/acme', name: 'Acme' };
  const fakeJson = {
    jobs: [
      { id: 1, title: 'Engineer', absolute_url: 'https://acme.com/1', location: { name: 'Remote' }, first_published: '2026-01-01T00:00:00Z' },
      { id: 2, title: 'No URL job', location: { name: 'NYC' } }, // dropped — no absolute_url
    ],
  };
  const ctx = { fetchJson: async () => fakeJson };
  const jobs = await fetchJsonApi(entry, ctx, GREENHOUSE_RECIPE);
  assert.equal(jobs.length, 1);
  assert.deepEqual(jobs[0], {
    title: 'Engineer', url: 'https://acme.com/1', company: 'Acme', location: 'Remote', postedAt: Date.parse('2026-01-01T00:00:00Z'),
  });
});

test('json_api: lever recipe (top-level array, different field paths) reuses the same engine', async () => {
  const entry = { careers_url: 'https://jobs.lever.co/acme', name: 'Acme' };
  assert.equal(resolveApiUrl(entry, LEVER_RECIPE), 'https://api.lever.co/v0/postings/acme');
  const fakeJson = [
    { text: 'Backend Eng', hostedUrl: 'https://jobs.lever.co/acme/1', categories: { location: 'Berlin' } },
  ];
  const ctx = { fetchJson: async () => fakeJson };
  const jobs = await fetchJsonApi(entry, ctx, LEVER_RECIPE);
  assert.deepEqual(jobs, [{ title: 'Backend Eng', url: 'https://jobs.lever.co/acme/1', company: 'Acme', location: 'Berlin', description: '' }]);
});

test('json_api: hostPattern supports per-tenant subdomain hosts (recruitee-style), rejecting a non-matching host', () => {
  const entry = { careers_url: 'https://acme.recruitee.com/careers', name: 'Acme' };
  assert.equal(resolveApiUrl(entry, RECRUITEE_RECIPE), 'https://acme.recruitee.com/api/offers/');
  const evil = { api: 'https://evil.example.com/api/offers/', name: 'Acme' };
  assert.throws(() => resolveApiUrl(evil, RECRUITEE_RECIPE), /untrusted hostname/);
});

test('json_api: hostPattern recipe maps the simple offers-with-location case (recruitee-style)', async () => {
  const entry = { careers_url: 'https://acme.recruitee.com/careers', name: 'Acme' };
  const fakeJson = { offers: [{ title: 'Engineer', careers_url: 'https://acme.recruitee.com/o/1', location: 'Berlin, Germany' }] };
  const ctx = { fetchJson: async () => fakeJson };
  const jobs = await fetchJsonApi(entry, ctx, RECRUITEE_RECIPE);
  assert.deepEqual(jobs, [{ title: 'Engineer', url: 'https://acme.recruitee.com/o/1', company: 'Acme', location: 'Berlin, Germany' }]);
});

test('json_api: no code changes between two providers — same fetchJsonApi call, different config_json', () => {
  // The whole point of the family: greenhouse and lever differ ONLY in the
  // recipe object passed in, never in engine code.
  assert.notDeepEqual(GREENHOUSE_RECIPE, LEVER_RECIPE);
  assert.equal(typeof fetchJsonApi, 'function');
});

test('json_api: lever recipe merges categories.allLocations like lever.mjs resolveLocation()', async () => {
  const entry = { careers_url: 'https://jobs.lever.co/acme', name: 'Acme' };
  const fakeJson = [{
    text: 'Backend Eng', hostedUrl: 'https://jobs.lever.co/acme/1',
    categories: { location: 'Barcelona', allLocations: ['Barcelona', 'Montevideo'] },
    descriptionPlain: 'Full JD text', createdAt: 1700000000000,
  }];
  const ctx = { fetchJson: async () => fakeJson };
  const jobs = await fetchJsonApi(entry, ctx, LEVER_RECIPE);
  assert.deepEqual(jobs, [{
    title: 'Backend Eng', url: 'https://jobs.lever.co/acme/1', company: 'Acme',
    location: 'Barcelona; Montevideo', description: 'Full JD text', postedAt: 1700000000000,
  }]);
});

test('json_api: greenhouse recipe with secondaryEnrichment resolves work-model-only locations via /offices, like greenhouse.mjs', async () => {
  const entry = { careers_url: 'https://boards.greenhouse.io/acme', name: 'Acme' };
  const jobsJson = {
    jobs: [
      { id: 1, title: 'Engineer', absolute_url: 'https://acme.com/1', location: { name: 'Hybrid' } },
      { id: 2, title: 'Analyst', absolute_url: 'https://acme.com/2', location: { name: 'Remote (Germany)' } }, // has geography — left alone
    ],
  };
  const officesJson = {
    offices: [{ name: 'Berlin', departments: [{ jobs: [{ id: 1 }] }], children: [] }],
  };
  const ctx = { fetchJson: async (url) => (url.endsWith('/offices') ? officesJson : jobsJson) };
  const jobs = await fetchJsonApi(entry, ctx, GREENHOUSE_RECIPE_WITH_ENRICHMENT);
  assert.equal(jobs.find(j => j.url === 'https://acme.com/1').location, 'Hybrid · Berlin');
  assert.equal(jobs.find(j => j.url === 'https://acme.com/2').location, 'Remote (Germany)');
});

test('json_api: secondaryEnrichment skips the /offices request entirely when no location needs it (cost optimization preserved)', async () => {
  const entry = { careers_url: 'https://boards.greenhouse.io/acme', name: 'Acme' };
  const jobsJson = { jobs: [{ id: 1, title: 'Analyst', absolute_url: 'https://acme.com/1', location: { name: 'Remote (Germany)' } }] };
  let officesCalled = false;
  const ctx = { fetchJson: async (url) => { if (url.endsWith('/offices')) officesCalled = true; return jobsJson; } };
  await fetchJsonApi(entry, ctx, GREENHOUSE_RECIPE_WITH_ENRICHMENT);
  assert.equal(officesCalled, false);
});

const RECRUITEE_FULL_RECIPE = {
  hostPattern: '^[a-z0-9][a-z0-9-]*\\.recruitee\\.com$',
  urlPattern: {
    regex: '^https://([a-z0-9][a-z0-9-]*\\.recruitee\\.com)',
    template: 'https://{1}/api/offers/',
  },
  arrayPath: 'offers',
  requireUrl: false,
  urlFallbackChain: ['careers_url', 'url'],
  urlHttpsOnly: true,
  locationFallbackParts: [{ path: 'city' }, { path: 'country' }, { path: 'remote', literal: 'Remote' }],
  fields: { title: 'title', url: 'careers_url', location: 'location' },
};

test('json_api: recruitee recipe reproduces recruitee.mjs — careers_url→url fallback, https-only filter, city/country/remote assembly', async () => {
  const entry = { careers_url: 'https://channable.recruitee.com/', name: 'Channable' };
  const offersJson = {
    offers: [
      { title: 'Senior PM', careers_url: 'https://channable.recruitee.com/o/senior-pm', city: 'Utrecht', country: 'Netherlands', remote: false },
      { title: 'Backend Eng', url: 'https://channable.recruitee.com/o/backend', city: 'Amsterdam', country: 'Netherlands', remote: true },
      { title: 'AI Lead', location: 'Remote, EMEA' },
      { title: 'Recruitee domain', careers_url: 'https://channable.recruitee.com/o/good' },
      { title: 'Custom domain', careers_url: 'https://careers.hostaway.com/o/senior-backend' },
      { title: 'Insecure', careers_url: 'http://channable.recruitee.com/o/insecure' },
      { title: 'No URL field' },
    ],
  };
  const ctx = { fetchJson: async () => offersJson };
  const jobs = await fetchJsonApi(entry, ctx, RECRUITEE_FULL_RECIPE);
  assert.equal(jobs.length, 7);
  assert.equal(jobs[0].url, 'https://channable.recruitee.com/o/senior-pm');
  assert.equal(jobs[1].location, 'Amsterdam, Netherlands, Remote');
  assert.equal(jobs[2].location, 'Remote, EMEA');
  assert.equal(jobs[3].url, 'https://channable.recruitee.com/o/good');
  assert.equal(jobs[4].url, 'https://careers.hostaway.com/o/senior-backend');
  assert.equal(jobs[5].url, '');
  assert.equal(jobs[6].url, '');
});

test('json_api: recruitee recipe derives API URL from careers_url like recruitee.mjs', async () => {
  const url = resolveApiUrl({ careers_url: 'https://channable.recruitee.com/' }, RECRUITEE_FULL_RECIPE);
  assert.equal(url, 'https://channable.recruitee.com/api/offers/');
});

const BREEZY_FULL_RECIPE = {
  hostPattern: '^[a-z0-9][a-z0-9-]*\\.breezy\\.hr$',
  urlPattern: {
    regex: '^https://([a-z0-9][a-z0-9-]*\\.breezy\\.hr)',
    template: 'https://{1}/json',
  },
  applyUrlPatternToApi: true,
  arrayPath: '',
  urlHttpsOnly: true,
  locationFallbackParts: [{ path: 'location.city' }, { path: 'location.state' }, { path: 'location.country.name' }],
  remoteAppend: { flagPath: 'location.is_remote', literal: 'Remote', skipIfRegex: 'remote' },
  fields: { title: 'name', url: 'url', location: 'location.name', postedAt: 'published_date' },
};

test('json_api: breezy recipe derives /json feed from careers_url', () => {
  const url = resolveApiUrl({ careers_url: 'https://new-incentives.breezy.hr/' }, BREEZY_FULL_RECIPE);
  assert.equal(url, 'https://new-incentives.breezy.hr/json');
});

test('json_api: breezy recipe normalizes an explicit api: URL through the same urlPattern (applyUrlPatternToApi)', () => {
  const url = resolveApiUrl({ api: 'https://acme.breezy.hr', careers_url: 'https://example.com' }, BREEZY_FULL_RECIPE);
  assert.equal(url, 'https://acme.breezy.hr/json');
});

test('json_api: breezy recipe returns null for non-breezy or path-spoofed URLs', () => {
  assert.equal(resolveApiUrl({ careers_url: 'https://example.com/careers' }, BREEZY_FULL_RECIPE), null);
  assert.equal(resolveApiUrl({ careers_url: 'https://evil.example/acme.breezy.hr/json' }, BREEZY_FULL_RECIPE), null);
});

test('json_api: breezy recipe reproduces breezy.mjs — location.name preference, city/state/country assembly, Remote append (no dup)', () => {
  const sample = [
    {
      name: 'Assistant Field Manager',
      url: 'https://new-incentives.breezy.hr/p/b8e6-assistant-field-manager',
      published_date: '2026-05-25T14:45:23.799Z',
      location: { name: 'Niger, Sokoto, NG', city: 'Niger', country: { name: 'NG' }, is_remote: false },
    },
    {
      name: 'Remote Backend Engineer',
      url: 'https://new-incentives.breezy.hr/p/aa01-backend',
      location: { city: 'Lagos', state: 'Lagos', country: { name: 'NG' }, is_remote: true },
    },
    { name: 'No URL row', location: { name: 'Remote' } },
    { name: 'Insecure URL', url: 'http://new-incentives.breezy.hr/p/x', location: {} },
  ];
  const jobs = mapJobs(sample, { name: 'New Incentives' }, BREEZY_FULL_RECIPE);
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].title, 'Assistant Field Manager');
  assert.equal(jobs[0].location, 'Niger, Sokoto, NG');
  assert.equal(jobs[0].postedAt, Date.parse('2026-05-25T14:45:23.799Z'));
  assert.equal(jobs[1].location, 'Lagos, Lagos, NG, Remote');
  assert.equal(jobs[1].postedAt, undefined);

  const noDup = mapJobs(
    [{ name: 'R', url: 'https://acme.breezy.hr/p/r', location: { name: 'Remote, EMEA', is_remote: true } }],
    { name: 'X' },
    BREEZY_FULL_RECIPE,
  );
  assert.equal(noDup[0].location, 'Remote, EMEA');
});

// --- jobicy (board-wide fixed-feed provider) ---------------------------

const JOBICY_RECIPE = {
  fixedUrl: 'https://jobicy.com/api/v2/remote-jobs?count=50',
  allowedHosts: ['jobicy.com'],
  arrayPath: 'jobs',
  titleRequired: true,
  urlAllowedHosts: ['jobicy.com', 'www.jobicy.com'],
  fields: { title: 'jobTitle', url: 'url', location: 'jobGeo', postedAt: 'pubDate', company: 'companyName' },
  companyDefault: 'Jobicy',
};

test('json_api: fixedUrl reproduces jobicy.mjs — board-wide feed, no per-entry derivation', () => {
  assert.equal(resolveApiUrl({}, JOBICY_RECIPE), 'https://jobicy.com/api/v2/remote-jobs?count=50');
  assert.equal(resolveApiUrl({ careers_url: 'https://anything.example.com' }, JOBICY_RECIPE), JOBICY_RECIPE.fixedUrl);
});

test('json_api: titleRequired + urlAllowedHosts reproduce jobicy.mjs row-dropping (missing url, invalid url, empty title)', () => {
  const sample = {
    jobs: [
      { jobTitle: 'Senior AI Engineer', companyName: 'Acme Corp', jobGeo: 'Worldwide', url: 'https://jobicy.com/jobs/senior-ai-engineer', pubDate: '2026-06-27T10:00:00' },
      { jobTitle: 'Staff Backend Developer', companyName: 'Globex', jobGeo: 'Europe', url: 'https://jobicy.com/jobs/staff-backend-developer', pubDate: '2026-06-25T12:00:00Z' },
      { jobTitle: 'Role With Missing URL', companyName: 'Incomplete', jobGeo: 'USA', pubDate: '2026-06-24T08:00:00Z' },
      { jobTitle: 'Role With Invalid URL', companyName: 'Invalid', url: 'not-a-valid-url', jobGeo: 'USA' },
      { jobTitle: '', companyName: 'Empty Title', url: 'https://jobicy.com/jobs/empty-title', jobGeo: 'USA' },
    ],
  };
  const jobs = mapJobs(sample, { name: 'Jobicy Board' }, JOBICY_RECIPE);
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].title, 'Senior AI Engineer');
  assert.equal(jobs[0].company, 'Acme Corp');
  assert.equal(jobs[0].url, 'https://jobicy.com/jobs/senior-ai-engineer');
  assert.equal(jobs[0].location, 'Worldwide');
  assert.equal(jobs[0].postedAt, Date.parse('2026-06-27T10:00:00'));
  assert.equal(jobs[1].company, 'Globex');
});

test('json_api: fields.company falls back to entry.name then companyDefault (jobicy-style)', () => {
  const sample = { jobs: [{ jobTitle: 'Role', url: 'https://jobicy.com/jobs/x' }] };
  assert.equal(mapJobs(sample, { name: 'Fallback Name' }, JOBICY_RECIPE)[0].company, 'Fallback Name');
  assert.equal(mapJobs(sample, {}, JOBICY_RECIPE)[0].company, 'Jobicy');
});

// --- remotive (fixedUrl + urlRequireAbsolute + requireArrayShape) ------

const REMOTIVE_RECIPE = {
  fixedUrl: 'https://remotive.com/api/remote-jobs',
  urlRequireAbsolute: true,
  allowedHosts: ['remotive.com'],
  arrayPath: 'jobs',
  titleRequired: true,
  requireArrayShape: true,
  errorPrefix: 'remotive',
  fields: { title: 'title', url: 'url', location: 'candidate_required_location', company: 'company_name' },
  companyDefault: 'Remotive',
};

test('json_api: urlRequireAbsolute reproduces remotive.mjs — any absolute http(s) URL, no host allowlist', () => {
  const sample = {
    jobs: [
      { title: 'Staff AI Engineer', url: 'https://remotive.com/remote-jobs/acme-staff-ai-engineer', company_name: 'Acme Corp', candidate_required_location: 'Worldwide' },
      { title: '  Platform Engineer  ', url: '  https://remotive.com/remote-jobs/beta-platform-engineer  ', company_name: '' },
      { title: '', url: 'https://remotive.com/remote-jobs/bad-empty-title', company_name: 'Bad Co' },
      { title: 'Relative URL Role', url: '/remote-jobs/relative', company_name: 'Rel Co' },
    ],
  };
  const jobs = mapJobs(sample, { name: 'Remotive Board' }, REMOTIVE_RECIPE);
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].title, 'Staff AI Engineer');
  assert.equal(jobs[1].title, 'Platform Engineer');
  assert.equal(jobs[1].url, 'https://remotive.com/remote-jobs/beta-platform-engineer');
  assert.equal(jobs[1].company, 'Remotive Board');
});

test('json_api: requireArrayShape throws on a malformed board-wide feed response (remotive/jobicy-style fail-loud)', async () => {
  const ctx = { fetchJson: async () => ({ wrong: true }) };
  await assert.rejects(
    () => fetchJsonApi({ name: 'X' }, ctx, REMOTIVE_RECIPE),
    /unexpected API response/,
  );
});

test('json_api: company defaults to companyDefault when both company field and entry.name are missing (remotive-style)', () => {
  const jobs = mapJobs({ jobs: [{ title: 'Role', url: 'https://remotive.com/remote-jobs/x' }] }, {}, REMOTIVE_RECIPE);
  assert.equal(jobs[0].company, 'Remotive');
});

// --- pagination capability: arbeitnow.mjs + getonbrd.mjs ---

const ARBEITNOW_RECIPE = {
  fixedUrl: 'https://www.arbeitnow.com/api/job-board-api',
  allowedHosts: ['www.arbeitnow.com'],
  arrayPath: 'data',
  requireArrayShape: true,
  errorPrefix: 'arbeitnow',
  titleRequired: true,
  urlAllowedHosts: ['www.arbeitnow.com'],
  fields: { title: 'title', url: 'url', company: 'company_name', location: 'location', postedAt: 'created_at' },
  companyDefault: 'Arbeitnow',
  remoteAppend: { flagPath: 'remote', literal: 'Remote' },
  postedAtSecondsToMs: true,
  pagination: { pageParam: 'page', perPage: 100, maxPagesDefault: 3, maxPagesCap: 50, maxPagesField: 'max_pages' },
};

test('json_api: pagination reproduces arbeitnow.mjs — ?page=N built directly (ignores links.next), stops on short page', async () => {
  const mk = (i) => ({ title: `Role ${i}`, url: `https://www.arbeitnow.com/jobs/x${i}`, company_name: `Co ${i}`, location: 'Berlin', remote: false, created_at: 1782693032 + i });
  const page1 = Array.from({ length: 100 }, (_, i) => mk(i));
  const page2 = [mk(100), mk(101), { title: '', url: 'https://www.arbeitnow.com/jobs/bad' }];
  const requested = [];
  const ctx = {
    fetchJson: async (url, opts) => {
      requested.push({ url, redirect: opts?.redirect });
      const page = Number(new URL(url).searchParams.get('page'));
      if (page === 1) return { data: page1, links: { next: 'https://www.arbeitnow.com/api/job-board-api?search=foo&page=2' } };
      if (page === 2) return { data: page2, links: { next: null } };
      return { data: [] };
    },
  };
  const jobs = await fetchJsonApi({ name: 'Arbeitnow' }, ctx, ARBEITNOW_RECIPE);
  assert.equal(requested.length, 2);
  assert.equal(requested[0].url, 'https://www.arbeitnow.com/api/job-board-api?page=1');
  assert.equal(requested[1].url, 'https://www.arbeitnow.com/api/job-board-api?page=2');
  assert.ok(requested.every((r) => r.redirect === 'error'));
  assert.equal(jobs.length, 102);
});

test('json_api: pagination honors max_pages (arbeitnow-style cap)', async () => {
  const calls = [];
  const mk = (i) => ({ title: `R${i}`, url: `https://www.arbeitnow.com/jobs/${i}`, created_at: 1 });
  const ctx = { fetchJson: async (url) => { calls.push(url); return { data: Array.from({ length: 100 }, (_, i) => mk(i)) }; } };
  await fetchJsonApi({ name: 'Arbeitnow', max_pages: 1 }, ctx, ARBEITNOW_RECIPE);
  assert.equal(calls.length, 1);
  assert.equal(calls[0], 'https://www.arbeitnow.com/api/job-board-api?page=1');
});

const GETONBRD_RECIPE = {
  fixedUrl: 'https://www.getonbrd.com/api/v0/categories/programming/jobs',
  allowedHosts: ['www.getonbrd.com'],
  arrayPath: 'data',
  requireArrayShape: true,
  errorPrefix: 'getonbrd',
  titleRequired: true,
  urlFallbackChain: ['links.public_url'],
  urlAllowedHosts: ['www.getonbrd.com'],
  fields: { title: 'attributes.title', url: 'links.public_url', company: 'attributes.company.data.attributes.name', location: 'attributes.countries', postedAt: 'attributes.published_at' },
  postedAtSecondsToMs: true,
  companyDefault: 'Get on Board',
  locationRemoteOverride: { flagPath: 'attributes.remote', literal: 'Remote' },
  pagination: { pageParam: 'page', perPageParam: 'per_page', perPage: 100, extraParams: { 'expand[]': 'company' }, maxPagesDefault: 3, maxPagesCap: 50, maxPagesField: 'max_pages' },
};

test('json_api: pagination + locationRemoteOverride reproduce getonbrd.mjs — literal query string, remote replaces location', async () => {
  const sample = {
    data: [
      { attributes: { title: 'Staff AI Engineer', remote: true, countries: 'Remote', company: { data: { attributes: { name: 'Acme Corp' } } } }, links: { public_url: 'https://www.getonbrd.com/jobs/acme' } },
      { attributes: { title: 'Platform Engineer', remote: false, countries: ['Chile'], published_at: 1700000000, company: { data: { attributes: { name: '' } } } }, links: { public_url: 'https://www.getonbrd.com/jobs/beta' } },
    ],
  };
  let capturedUrl;
  const ctx = { fetchJson: async (url) => { capturedUrl = url; return sample; } };
  const jobs = await fetchJsonApi({ name: 'GOB Feed' }, ctx, GETONBRD_RECIPE);
  assert.equal(capturedUrl, 'https://www.getonbrd.com/api/v0/categories/programming/jobs?per_page=100&expand[]=company&page=1');
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].location, 'Remote');
  assert.equal(jobs[1].location, 'Chile');
  assert.equal(jobs[1].company, 'GOB Feed');
  assert.equal(jobs[1].postedAt, 1700000000000);
});

const ECHOJOBS_RECIPE = {
  fixedUrl: 'https://echojobs.io/api/jobs',
  allowedHosts: ['echojobs.io'],
  arrayPath: 'jobs',
  requireArrayShape: true,
  errorPrefix: 'echojobs',
  titleRequired: true,
  urlHttpsOnly: true,
  fields: { title: 'title', url: 'url', company: 'company_name', location: 'locations', postedAt: 'posted_at' },
  companyDefault: 'EchoJobs',
  locationValueMarker: {
    fieldPath: 'remote_type',
    cases: [
      { equals: 'hybrid', mode: 'append', literal: 'Hybrid', separator: ' · ', skipIfRegex: '\\bhybrid\\b' },
      { equals: 'remote', mode: 'replaceIfEmpty', literal: 'Remote' },
    ],
  },
  pagination: { pageParam: 'page', perPage: 100, perPageParam: 'per_page', maxPagesDefault: 3, maxPagesCap: 50, maxPagesField: 'max_pages' },
};

test('json_api: locationValueMarker reproduces echojobs.mjs — hybrid marker appended, remote replaces only when empty', async () => {
  const sample = {
    jobs: [
      { title: 'A', url: 'https://jobs.ashbyhq.com/acme/1', locations: ['Berlin'], remote_type: 'hybrid' },
      { title: 'B', url: 'https://jobs.ashbyhq.com/acme/2', locations: ['Berlin (Hybrid)'], remote_type: 'hybrid' },
      { title: 'C', url: 'https://jobs.ashbyhq.com/acme/3', remote_type: 'remote' },
      { title: 'D', url: 'https://jobs.ashbyhq.com/acme/4', locations: ['Berlin'], remote_type: 'remote' },
      { title: 'E', url: 'https://jobs.ashbyhq.com/acme/5', remote_type: 'on_site' },
    ],
  };
  const ctx = { fetchJson: async () => sample };
  const jobs = await fetchJsonApi({ name: 'EchoJobs' }, ctx, ECHOJOBS_RECIPE);
  assert.equal(jobs[0].location, 'Berlin · Hybrid');
  assert.equal(jobs[1].location, 'Berlin (Hybrid)');
  assert.equal(jobs[2].location, 'Remote');
  assert.equal(jobs[3].location, 'Berlin');
  assert.equal(jobs[4].location, '');
});

const SOLIDJOBS_RECIPE = {
  errorPrefix: 'solidjobs',
  directUrlField: 'careers_url',
  allowedHosts: ['solid.jobs'],
  arrayPath: 'jobs',
  requireArrayShape: true,
  fields: { title: 'title', url: 'url', location: 'locations', company: 'company' },
  locationArraySeparator: ', ',
};

test('json_api: directUrlField reproduces solidjobs.mjs — careers_url used verbatim as API URL, distinguishable missing-field error', async () => {
  const sample = { jobs: [{ title: 'Dev', url: 'https://solid.jobs/o/1', company: 'Acme', locations: ['Warszawa', 'Remote'] }] };
  let capturedUrl;
  const ctx = { fetchJson: async (url) => { capturedUrl = url; return sample; } };
  const jobs = await fetchJsonApi({ name: 'SolidJobs IT', careers_url: 'https://solid.jobs/public-api/offers/it?campaign=x' }, ctx, SOLIDJOBS_RECIPE);
  assert.equal(capturedUrl, 'https://solid.jobs/public-api/offers/it?campaign=x');
  assert.equal(jobs[0].company, 'Acme');
  assert.equal(jobs[0].location, 'Warszawa, Remote');

  await assert.rejects(
    fetchJsonApi({ name: 'No URL' }, ctx, SOLIDJOBS_RECIPE),
    /solidjobs: careers_url required/,
  );
});

// --- joinup.mjs cutover: htmlEmbeddedJson, urlTemplate, titleFallbackChain,
// locationObjectFields, postedAtAutoScale ---
import { JOINUP_RECIPE } from '../../providers/joinup.mjs';

test('json_api: htmlEmbeddedJson reproduces joinup.mjs — __NEXT_DATA__ extraction, urlTemplate, title/location fallback, dual-scale postedAt', async () => {
  const nextData = JSON.stringify({
    props: { pageProps: { serverState: { initialResults: { jobs: { results: [{ hits: [
      { title: 'Head of Finance', startup: 'Acme', slug: 'acme-hof', location: 'Zurich', created: '2026-01-02' },
      { headline: 'Only headline', startup: 'Beta', slug: 'beta-oh', location: { name: 'Bern', city: 'Bern' }, created: 1_700_000_000 },
      { title: 'No slug', startup: 'Gamma', slug: '', location: 'Basel' },
      { title: '', headline: '', startup: 'Delta', slug: 'delta-notitle', location: 'Geneva' },
    ] }] } } } } },
  });
  const ctx = { fetchText: async () => `<script id="__NEXT_DATA__" type="application/json">${nextData}</script>` };
  const jobs = await fetchJsonApi({ name: 'J' }, ctx, JOINUP_RECIPE);

  assert.equal(jobs.length, 2); // "No slug" (empty url) and "No title" (no title/headline) both dropped
  assert.equal(jobs[0].url, 'https://joinup.ch/job/acme-hof');
  assert.equal(jobs[0].title, 'Head of Finance');
  assert.equal(jobs[0].postedAt, Date.parse('2026-01-02'));
  assert.equal(jobs[1].title, 'Only headline'); // titleFallbackChain: title -> headline
  assert.equal(jobs[1].url, 'https://joinup.ch/job/beta-oh');
  assert.equal(jobs[1].location, 'Bern'); // locationObjectFields: {name, city} -> name
  assert.equal(jobs[1].postedAt, 1_700_000_000_000); // postedAtAutoScale: seconds -> ms

  await assert.rejects(
    fetchJsonApi({ name: 'J' }, { fetchText: async () => '<html>no data here</html>' }, JOINUP_RECIPE),
    /joinup: J page is missing __NEXT_DATA__/,
  );
  await assert.rejects(
    fetchJsonApi({ name: 'J' }, { fetchText: async () => '<script id="__NEXT_DATA__" type="application/json">{"props": {oops,,}</script>' }, JOINUP_RECIPE),
    /joinup: J failed to parse __NEXT_DATA__/,
  );
});

// --- join.mjs cutover: knownTotal pagination + htmlEmbeddedJson combined,
// urlTemplateRootField (root-level payload field, not per-job) ---
import { JOIN_RECIPE } from '../../providers/join.mjs';

test('json_api: knownTotal pagination over htmlEmbeddedJson reproduces join.mjs — root-field urlTemplate, ctx.maxPages, entry.max_pages cap+warning', async () => {
  const page = (jobs, pageCount, domain = 'acme-corp') => `<script id="__NEXT_DATA__">${JSON.stringify({
    props: { pageProps: { initialState: { company: { domain }, jobs: { items: jobs, pagination: { pageCount } } } } },
  })}</script>`;

  // Single page: urlTemplateRootField pulls the domain from the root payload, not the job.
  const single = await fetchJsonApi(
    { name: 'Acme', careers_url: 'https://join.com/companies/acme-corp' },
    { fetchText: async () => page([{ title: 'Engineer', idParam: 'j1', city: { cityName: 'Remote' } }], 1) },
    JOIN_RECIPE,
  );
  assert.equal(single.length, 1);
  assert.equal(single[0].url, 'https://join.com/companies/acme-corp/jobs/j1');
  assert.equal(single[0].location, 'Remote');
  assert.equal(single[0].company, 'Acme');

  // knownTotal: fetches exactly pageCount pages (not stop-on-short-page), first page has no ?page= param.
  const pages = [page([{ title: 'A', idParam: '1', city: {} }], 2), page([{ title: 'B', idParam: '2', city: {} }], 2)];
  const seenUrls = [];
  let calls = 0;
  const paged = await fetchJsonApi(
    { name: 'Acme', careers_url: 'https://join.com/companies/acme-corp' },
    { fetchText: async (url) => { seenUrls.push(url); return pages[calls++]; } },
    JOIN_RECIPE,
  );
  assert.equal(paged.length, 2);
  assert.equal(seenUrls[0], 'https://join.com/companies/acme-corp');
  assert.equal(seenUrls[1], 'https://join.com/companies/acme-corp?page=2');

  // ctx.maxPages caps regardless of reported pageCount.
  let cappedCalls = 0;
  const capped = await fetchJsonApi(
    { name: 'Acme', careers_url: 'https://join.com/companies/acme-corp' },
    { maxPages: 1, fetchText: async () => { cappedCalls++; return page([{ title: 'A', idParam: '1', city: {} }], 5); } },
    JOIN_RECIPE,
  );
  assert.equal(cappedCalls, 1);
  assert.equal(capped.length, 1);

  // entry.max_pages caps and warns (ctx.maxPages unset).
  let overrideCalls = 0;
  const warnings = [];
  const realErr = console.error;
  console.error = (...a) => warnings.push(a.join(' '));
  let overrideJobs;
  try {
    overrideJobs = await fetchJsonApi(
      { name: 'Acme', careers_url: 'https://join.com/companies/acme-corp', max_pages: 2 },
      { fetchText: async () => { overrideCalls++; return page([{ title: `J${overrideCalls}`, idParam: String(overrideCalls), city: {} }], 9999); } },
      JOIN_RECIPE,
    );
  } finally {
    console.error = realErr;
  }
  assert.equal(overrideCalls, 2);
  assert.equal(overrideJobs.length, 2);
  assert.ok(warnings.some((w) => w.includes('truncated at max_pages=2')));

  // urlTemplateRootField fallback: no company.domain in payload -> falls back to
  // the entry-derived slug via urlPattern, mirroring `state.company?.domain || slug`.
  const noDomain = await fetchJsonApi(
    { name: 'Acme', careers_url: 'https://join.com/companies/acme-corp' },
    { fetchText: async () => `<script id="__NEXT_DATA__">${JSON.stringify({
      props: { pageProps: { initialState: { jobs: { items: [{ title: 'X', idParam: 'x1', city: {} }], pagination: { pageCount: 1 } } } } },
    })}</script>` },
    JOIN_RECIPE,
  );
  assert.equal(noDomain[0].url, 'https://join.com/companies/acme-corp/jobs/x1');

  // Non-array items on a paginated (non-first) page throws, doesn't silently drop.
  const brokenPages = [page([{ title: 'A', idParam: '1', city: {} }], 2), page({ not: 'array' }, 2)];
  let brokenCalls = 0;
  await assert.rejects(
    fetchJsonApi(
      { name: 'Acme', careers_url: 'https://join.com/companies/acme-corp' },
      { fetchText: async () => brokenPages[brokenCalls++] },
      JOIN_RECIPE,
    ),
    /join: unexpected API response on page 2/,
  );
});

// --- pinpoint.mjs: pure config-only drop-in onto existing capabilities
// (hostPattern, urlFallbackChain/urlHttpsOnly, locationFallbackParts,
// fields.company/companyDefault) — no new capability needed. ---
const PINPOINT_RECIPE = {
  hostPattern: '^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.pinpointhq\\.com$',
  urlPattern: {
    regex: '^https://([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.pinpointhq\\.com)',
    template: 'https://{1}/postings.json',
  },
  arrayPath: 'data',
  requireUrl: true,
  titleRequired: true,
  urlFallbackChain: ['url'],
  urlHttpsOnly: true,
  locationFallbackParts: [{ path: 'location.city' }, { path: 'location.province' }],
  fields: { title: 'title', location: 'location.name' },
};

test('json_api: pure config-only recipe reproduces pinpoint.mjs — hostPattern + urlFallbackChain + locationFallbackParts, no new capability', async () => {
  const entry = { careers_url: 'https://workwithus.pinpointhq.com', name: 'Pinpoint' };
  assert.equal(resolveApiUrl(entry, PINPOINT_RECIPE), 'https://workwithus.pinpointhq.com/postings.json');

  const fakeJson = {
    data: [
      { title: 'Senior Product Manager', url: 'https://workwithus.pinpointhq.com/en/postings/abc-123', location: { city: 'London', province: 'London', name: 'Remote' } },
      { title: '  Backend Engineer  ', url: '  https://workwithus.pinpointhq.com/en/postings/def-456  ', location: { city: 'Berlin', province: 'Berlin' } },
      { title: 'No Location Role', url: 'https://workwithus.pinpointhq.com/en/postings/ghi-789' },
      { title: '', url: 'https://workwithus.pinpointhq.com/en/postings/jkl' },
      { title: 'Missing URL Role' },
      { title: 'Relative URL Role', url: '/en/postings/mno' },
      { title: 'Insecure URL Role', url: 'http://workwithus.pinpointhq.com/en/postings/pqr' },
    ],
  };
  const jobs = mapJobs(fakeJson, { name: 'Pinpoint' }, PINPOINT_RECIPE);
  assert.deepEqual(jobs, [
    { title: 'Senior Product Manager', url: 'https://workwithus.pinpointhq.com/en/postings/abc-123', location: 'Remote', company: 'Pinpoint' },
    { title: 'Backend Engineer', url: 'https://workwithus.pinpointhq.com/en/postings/def-456', location: 'Berlin, Berlin', company: 'Pinpoint' },
    { title: 'No Location Role', url: 'https://workwithus.pinpointhq.com/en/postings/ghi-789', location: '', company: 'Pinpoint' },
  ]);
});

// --- himalayas.mjs: urlHostPattern — per-candidate hostname re-validation on
// a urlFallbackChain, distinct from the single-endpoint hostPattern/allowedHosts
// (assertAllowedHost). A candidate whose host doesn't match is skipped (not
// thrown), same as an unparsable URL or a non-https one. ---
const HIMALAYAS_RECIPE = {
  fixedUrl: 'https://himalayas.app/jobs/api?limit=50',
  allowedHosts: ['himalayas.app'],
  arrayPath: 'jobs',
  requireArrayShape: true,
  errorPrefix: 'himalayas',
  urlFallbackChain: ['applicationLink', 'guid'],
  urlHttpsOnly: true,
  urlHostPattern: '^(?:[a-z0-9-]+\\.)?himalayas\\.app$',
  titleRequired: true,
  postedAtAutoScale: true,
  fields: { title: 'title', url: 'applicationLink', company: 'companyName', location: 'locationRestrictions', postedAt: 'pubDate' },
};

test('json_api: urlHostPattern reproduces himalayas.mjs — per-candidate host re-check skips an off-host applicationLink and falls through to guid', () => {
  const jobs = mapJobs(
    {
      jobs: [
        // off-host applicationLink is skipped by urlHostPattern, guid (on-host) wins
        { title: 'Role A', companyName: 'Off Host Co', applicationLink: 'https://example.com/jobs/a', guid: 'https://himalayas.app/jobs/a-guid' },
        // off-host on BOTH candidates -> dropped (requireUrl default true)
        { title: 'Role B', companyName: 'Both Off Co', applicationLink: 'https://evil.example.com/b', guid: 'https://not-himalayas.example.com/b' },
        // subdomain of himalayas.app is accepted
        { title: 'Role C', companyName: 'Subdomain Co', applicationLink: 'https://boards.himalayas.app/jobs/c' },
      ],
    },
    { name: 'Himalayas' },
    HIMALAYAS_RECIPE,
  );
  assert.deepEqual(jobs, [
    { title: 'Role A', url: 'https://himalayas.app/jobs/a-guid', company: 'Off Host Co', location: '' },
    { title: 'Role C', url: 'https://boards.himalayas.app/jobs/c', company: 'Subdomain Co', location: '' },
  ]);
});

// --- comeet.mjs: directUrlFields (multi-field verbatim priority, each
// host+path validated — non-comeet or path-spoofed candidates are skipped,
// not thrown), requiredPathPrefix, redactQueryParams. ---
const COMEET_RECIPE = {
  allowedHosts: ['www.comeet.co'],
  requiredPathPrefix: '/careers-api/',
  redactQueryParams: ['token'],
  directUrlFields: ['api', 'careers_url'],
  missingUrlMessage: 'cannot derive API URL for {name} (set api: to the full careers-api positions URL)',
  arrayPath: '',
  fields: { title: 'name', url: 'url_active_page' },
};

test('json_api: directUrlFields tries api then careers_url, each host+path validated (comeet-style)', () => {
  assert.equal(
    resolveApiUrl({ api: 'https://www.comeet.co/careers-api/2.0/company/X/positions?token=secret' }, COMEET_RECIPE),
    'https://www.comeet.co/careers-api/2.0/company/X/positions?token=secret',
  );
  assert.equal(
    resolveApiUrl({ careers_url: 'https://www.comeet.co/careers-api/2.0/company/Y/positions?token=s2' }, COMEET_RECIPE),
    'https://www.comeet.co/careers-api/2.0/company/Y/positions?token=s2',
  );
  // api set but path-spoofed (wrong path prefix) -> skipped, careers_url wins
  assert.equal(
    resolveApiUrl(
      { api: 'https://www.comeet.co/not-careers-api/x', careers_url: 'https://www.comeet.co/careers-api/2.0/company/Z/positions?token=s3' },
      COMEET_RECIPE,
    ),
    'https://www.comeet.co/careers-api/2.0/company/Z/positions?token=s3',
  );
  // neither field is a valid comeet careers-api URL -> null
  assert.equal(resolveApiUrl({ careers_url: 'https://www.comeet.co/jobs' }, COMEET_RECIPE), null);
});

test('json_api: redactQueryParams strips a token from assertAllowedHost error text', async () => {
  // directUrlField (singular) has no pre-validation gate — unlike
  // directUrlFields, an off-host candidate reaches assertAllowedHost's throw.
  const recipe = { directUrlField: 'api', allowedHosts: ['www.comeet.co'], redactQueryParams: ['token'], errorPrefix: 'comeet', fields: { title: 'name' } };
  await assert.rejects(
    () => fetchJsonApi({ name: 'Acme', api: 'https://evil.example.com/x?token=not-a-super-secret' }, {}, recipe),
    (err) => {
      assert.match(err.message, /untrusted hostname/);
      assert.ok(!err.message.includes('not-a-super-secret'), 'token leaked into error message');
      return true;
    },
  );
});

test('json_api: missingUrlMessage substitutes {name} for the generic "cannot derive API URL" error (comeet-style)', async () => {
  await assert.rejects(
    () => fetchJsonApi({ name: 'Acme' }, {}, { ...COMEET_RECIPE, errorPrefix: 'comeet' }),
    /comeet: cannot derive API URL for Acme \(set api: to the full careers-api positions URL\)/,
  );
});

test('json_api: redactUrl redacts named query params, falling back to a regex strip on an unparsable URL', () => {
  assert.equal(redactUrl('https://x.com/a?token=not-a-secret&keep=1', ['token']), 'https://x.com/a?token=REDACTED&keep=1');
  assert.equal(redactUrl('not a url ?token=secret', ['token']), 'not a url ?token=REDACTED');
});

test('json_api: dropIf, urlTemplateValuePattern, companyFallbackChain, remoteAppend.flagPaths reproduce 4dayweek.mjs', () => {
  const FOURDAYWEEK_RECIPE = {
    fixedUrl: 'https://4dayweek.io/api/jobs',
    allowedHosts: ['4dayweek.io'],
    arrayPath: 'jobs',
    requireArrayShape: true,
    titleRequired: true,
    dropIf: { path: 'is_expired', equals: true },
    fields: {
      title: 'title',
      url: 'slug',
      urlTemplate: 'https://4dayweek.io/job/{value}',
      urlTemplateValuePattern: '^[A-Za-z0-9][A-Za-z0-9-]*$',
      location: 'location',
    },
    locationFallbackParts: [{ path: 'locations.0.city' }, { path: 'locations.0.country' }],
    companyFallbackChain: ['company_name', 'company.name'],
    companyDefault: '4 Day Week',
    remoteAppend: { flagPaths: ['work_arrangement', 'locations.0.work_arrangement'], flagEquals: 'remote', literal: 'Remote' },
  };
  const json = {
    jobs: [
      { title: 'Expired', slug: 'x-1', is_expired: true },
      { title: 'Unsafe slug', slug: 'a/b' },
      { title: 'Remote Role', slug: 'remote-role', company_name: 'Acme', locations: [{ city: 'Berlin', country: 'Germany' }], work_arrangement: 'remote' },
      { title: 'Nested Co Role', slug: 'nested-1', company: { name: 'Nested Co' }, locations: [{ city: 'Lisbon', country: 'Portugal' }] },
    ],
  };
  const rows = mapJobs(json, { name: 'Fallback' }, FOURDAYWEEK_RECIPE);
  assert.equal(rows.length, 2, 'drops expired row and unsafe-slug row');
  assert.deepEqual(
    rows.map((r) => [r.url, r.company, r.location]),
    [
      ['https://4dayweek.io/job/remote-role', 'Acme', 'Berlin, Germany, Remote'],
      ['https://4dayweek.io/job/nested-1', 'Nested Co', 'Lisbon, Portugal'],
    ],
  );
});

test('json_api: keywordPaged startPage:0 + stopOnFalsyPath + contentType reproduce tkms.mjs (POST-pagination completion kit)', async () => {
  const { TKMS_RECIPE_CONFIG } = await import('../../providers/_tkms-recipe.mjs');
  const pages = [
    { totalHits: 3, nextPage: 1, jobs: [{ data: { id: '1', title: 'A' } }] },
    { totalHits: 3, nextPage: null, jobs: [{ data: { id: '2', title: 'B' } }] },
  ];
  const bodies = [];
  let sawContentType;
  const ctx = {
    fetchJson: async (_url, opts) => {
      sawContentType = opts.headers['content-type'];
      const body = JSON.parse(opts.body);
      bodies.push(body);
      return pages[body.page];
    },
  };
  const jobs = await fetchJsonApi({ name: 'TKMS', careers_url: 'https://jobs.tkmsgroup.com/en' }, ctx, TKMS_RECIPE_CONFIG);
  assert.deepEqual(bodies.map((b) => b.page), [0, 1], 'page starts at startPage:0, not 1');
  assert.equal(sawContentType, 'application/json', 'contentType defaults unchanged when config.pagination.contentType is absent');
  assert.equal(jobs.length, 2, 'both pages collected before stopping on nextPage:null');
  assert.equal(bodies.length, 2, 'stops after the page reporting nextPage:null — no extra request');
});

test('json_api: keywordPaged config.pagination.contentType overrides the POST content-type header', async () => {
  let sawContentType;
  const config = {
    allowedHosts: ['example.test'],
    fixedUrl: 'https://example.test/api/search',
    arrayPath: 'items',
    fields: { title: 'title', url: 'url' },
    pagination: {
      strategy: 'keywordPaged',
      method: 'POST',
      contentType: 'application/infiniteSearch+json',
      bodyTemplate: { page: '{page}' },
      perPage: 10,
    },
  };
  const ctx = {
    fetchJson: async (_url, opts) => {
      sawContentType = opts.headers['content-type'];
      return { items: [] };
    },
  };
  await fetchJsonApi({ name: 'Acme' }, ctx, config);
  assert.equal(sawContentType, 'application/infiniteSearch+json');
});

test('json_api: keywordPaged config.pagination.pageQueryParam carries the page number on a POST URL, alongside extraParams', async () => {
  const seenUrls = [];
  const config = {
    allowedHosts: ['example.test'],
    fixedUrl: 'https://example.test/api/search',
    arrayPath: 'items',
    fields: { title: 'title', url: 'url' },
    pagination: {
      strategy: 'keywordPaged',
      method: 'POST',
      pageQueryParam: 'pageTo',
      extraParams: { sort: 'newest' },
      bodyTemplate: { criteria: {} },
      perPage: 10,
    },
  };
  const pages = [
    { items: [{ title: 'A', url: 'https://example.test/a' }] },
    { items: [] },
  ];
  let call = 0;
  const ctx = {
    fetchJson: async (url) => { seenUrls.push(url); return pages[call++]; },
  };
  await fetchJsonApi({ name: 'Acme' }, ctx, config);
  assert.deepEqual(seenUrls, [
    'https://example.test/api/search?pageTo=1&sort=newest',
    'https://example.test/api/search?pageTo=2&sort=newest',
  ]);
});

test('json_api: keywordPaged POST with no pageQueryParam/extraParams keeps a bare URL (byte-identical to before this capability)', async () => {
  const seenUrls = [];
  const config = {
    allowedHosts: ['example.test'],
    fixedUrl: 'https://example.test/api/search',
    arrayPath: 'items',
    fields: { title: 'title', url: 'url' },
    pagination: { strategy: 'keywordPaged', method: 'POST', bodyTemplate: { page: '{page}' }, perPage: 10 },
  };
  const ctx = { fetchJson: async (url) => { seenUrls.push(url); return { items: [] }; } };
  await fetchJsonApi({ name: 'Acme' }, ctx, config);
  assert.deepEqual(seenUrls, ['https://example.test/api/search']);
});

test('json_api: keywordPaged config.pagination.totalPagesPath stops on a reported PAGE count, not an item count', async () => {
  const config = {
    allowedHosts: ['example.test'],
    fixedUrl: 'https://example.test/api/search',
    arrayPath: 'items',
    fields: { title: 'title', url: 'url' },
    pagination: {
      strategy: 'keywordPaged',
      method: 'POST',
      totalPagesPath: 'totalPages',
      bodyTemplate: { page: '{page}' },
      perPage: 100, // deliberately large so a short-page stop never fires
    },
  };
  const pages = [
    { totalPages: 2, items: [{ title: 'A', url: 'https://example.test/a' }] },
    { totalPages: 2, items: [{ title: 'B', url: 'https://example.test/b' }] },
  ];
  let call = 0;
  const requests = [];
  const ctx = { fetchJson: async () => { requests.push(call); return pages[call++]; } };
  const jobs = await fetchJsonApi({ name: 'Acme' }, ctx, config);
  assert.equal(requests.length, 2, 'stops after page 2 of 2 — no 3rd request');
  assert.equal(jobs.length, 2);
});

test('json_api: keywordPaged totalPagesPath counts pages, not items on a page (unit-trap regression)', async () => {
  const config = {
    allowedHosts: ['example.test'],
    fixedUrl: 'https://example.test/api/search',
    arrayPath: 'items',
    fields: { title: 'title', url: 'url' },
    pagination: { strategy: 'keywordPaged', method: 'POST', totalPagesPath: 'totalPages', bodyTemplate: {}, perPage: 1 },
  };
  let call = 0;
  const pages = [
    { totalPages: 1, items: [{ title: 'A', url: 'https://example.test/a' }, { title: 'B', url: 'https://example.test/b' }] },
  ];
  const ctx = { fetchJson: async () => pages[call++] };
  const jobs = await fetchJsonApi({ name: 'Acme' }, ctx, config);
  assert.equal(call, 1, 'stops after page 1 of 1 — totalPages counts pages, not the 2 items on that page');
  assert.equal(jobs.length, 2);
});

test('json_api: keywordPaged POST + bodyTemplate + emptyRetries/retryBackoffMs reproduces meituan.mjs', async () => {
  const { MEITUAN_RECIPE_CONFIG } = await import('../../providers/_meituan-recipe.mjs');
  const calls = [];
  const sleeps = [];
  const ctx = {
    sleep: async (ms) => { sleeps.push(ms); },
    fetchJson: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      calls.push({ pageNo: body.page.pageNo, pageSize: body.page.pageSize, keywords: body.keywords });
      if (calls.length === 1) {
        // first call: empty page, should retry
        return { data: { page: { totalCount: 1 }, list: [] } };
      }
      return {
        data: {
          page: { totalCount: 1 },
          list: [{ jobUnionId: 'x1', name: 'AI Engineer', cityList: [{ name: '北京市' }] }],
        },
      };
    },
  };
  const jobs = await fetchJsonApi({ name: '美团', careers_url: 'https://zhaopin.meituan.com/web/social' }, ctx, MEITUAN_RECIPE_CONFIG);
  assert.equal(jobs.length, 1, 'retries the empty first page and picks up the job on retry');
  assert.equal(calls[0].pageSize, 100, 'bodyTemplate substitutes {perPage} into a nested body field');
  assert.equal(calls[1].pageNo, 1, 'retry re-requests the same page number');
  assert.ok(sleeps.some((ms) => ms === 1500), 'backs off retryBackoffMs*attempt between empty-page retries');
});

test('json_api: keywordPaged csrfCookieHeader + inBandErrorField + experienceRange reproduce alibaba.mjs', async () => {
  const { ALIBABA_RECIPE_CONFIG } = await import('../../providers/_alibaba-recipe.mjs');
  const calls = [];
  const ctx = {
    sleep: async () => {},
    fetchJson: async (_url, opts) => {
      calls.push({ headers: opts.headers, body: JSON.parse(opts.body) });
      return {
        success: true,
        content: {
          totalCount: 1,
          datas: [{ id: 1, name: 'Role', workLocations: ['杭州', '北京'], experience: { from: 3, to: 5 } }],
        },
      };
    },
  };
  const jobs = await fetchJsonApi({ name: '阿里巴巴', careers_url: 'https://talent.alibaba.com/off-campus/position-list' }, ctx, ALIBABA_RECIPE_CONFIG);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].location, '杭州/北京');
  assert.ok(jobs[0].description.includes('经验: 3-5年'), 'experienceRange formats a closed from/to range');
  const h = calls[0].headers;
  assert.equal(h.cookie, `XSRF-TOKEN=${h['x-xsrf-token']}`, 'csrfCookieHeader sends matching cookie/header pair');

  const inBand = { ...ctx, fetchJson: async () => ({ success: false, errorMsg: 'nope' }) };
  await assert.rejects(
    () => fetchJsonApi({ name: '阿里巴巴', careers_url: 'https://talent.alibaba.com/off-campus/position-list' }, inBand, ALIBABA_RECIPE_CONFIG),
    /API error: nope/,
  );
});

import { LANDINGJOBS_RECIPE } from '../../providers/landingjobs.mjs';

test('json_api: companyFromUrlPathSegment reproduces landingjobs.mjs — company derived from /at/<slug>/ URL segment', async () => {
  const ctx = {
    fetchJson: async () => ([
      { title: 'Senior Java Dev', url: 'https://landing.jobs/at/inscale/senior-java-dev', locations: [{ city: 'Lisbon', country_code: 'PT' }], remote: false, published_at: '2025-02-26T09:38:38.127Z' },
      { title: 'Off-shape', url: 'https://landing.jobs/jobs/99' }, // no /at/<slug>/ → falls back to entry.name
    ]),
  };
  const jobs = await fetchJsonApi({ name: 'Fallback Name' }, ctx, LANDINGJOBS_RECIPE);
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].company, 'Inscale', 'derives company from the /at/<slug>/ URL segment, humanized');
  assert.equal(jobs[0].location, 'Lisbon, PT');
  assert.equal(jobs[1].company, 'Fallback Name', 'falls back to entry.name when the URL has no /at/<slug>/ segment');
});

import { YOURATOR_RECIPE } from '../../providers/yourator.mjs';

test('json_api: shortPage pagination honors ctx.maxPages as a hard cap (yourator-style liveness probe)', async () => {
  const requested = [];
  const ctx = {
    maxPages: 1,
    fetchJson: async (url) => {
      requested.push(url);
      return { payload: { hasMore: true, jobs: [{ name: 'T', path: '/companies/x/jobs/1' }] } };
    },
  };
  const jobs = await fetchJsonApi({ name: 'Yourator' }, ctx, YOURATOR_RECIPE);
  assert.equal(requested.length, 1, 'ctx.maxPages caps a shortPage-strategy walk even though the page itself signals more');
  assert.equal(jobs.length, 1);
});

test('json_api: shortPage pagination without ctx.maxPages falls back to the entry/default cap unchanged', async () => {
  const requested = [];
  const ctx = {
    fetchJson: async (url) => {
      requested.push(url);
      const page = Number(new URL(url).searchParams.get('page'));
      return { payload: { hasMore: page < 3, jobs: [{ name: `T${page}`, path: `/companies/x/jobs/${page}` }] } };
    },
  };
  const jobs = await fetchJsonApi({ name: 'Yourator' }, ctx, YOURATOR_RECIPE);
  assert.equal(requested.length, 3, 'walks until hasMore:false with no ctx.maxPages cap in play');
  assert.equal(jobs.length, 3);
});

test('json_api: urlFallbackChain per-entry stripQueryParamPrefix + rootRelativeOrigin reproduce yourator.mjs', async () => {
  const ctx = { fetchJson: async () => ({ payload: { hasMore: false, jobs: [
    { name: 'Ad-tracked', path: '/companies/x/jobs/1', thirdPartyUrl: 'https://acme.breezy.hr/p/1?utm_source=yourator&ref=keep' },
    { name: 'Board fallback', path: '/companies/x/jobs/2' },
    { name: 'Escaped path', path: '//evil.example/x' },
  ] } }) };
  const jobs = await fetchJsonApi({ name: 'Yourator' }, ctx, YOURATOR_RECIPE);
  assert.equal(jobs.length, 2, 'the protocol-relative escape candidate is dropped, not resolved to an off-host URL');
  assert.equal(jobs[0].url, 'https://acme.breezy.hr/p/1?ref=keep', 'per-entry stripQueryParamPrefix removes utm_* from the ATS candidate only');
  assert.equal(jobs[1].url, 'https://www.yourator.co/companies/x/jobs/2', 'rootRelativeOrigin resolves the board-page fallback against the fixed origin');
});

// --- config.headers / config.timeoutMs (opt-in transport capability) ---

test('json_api: config.headers reach the transport on the single-shot GET path', async () => {
  let capturedOpts;
  const ctx = { fetchJson: async (_url, opts) => { capturedOpts = opts; return { jobs: [] }; } };
  const config = { ...GREENHOUSE_RECIPE, headers: { 'X-API-Key': 'secret' } };
  await fetchJsonApi({ name: 'Acme', careers_url: 'https://boards.greenhouse.io/acme' }, ctx, config);
  assert.equal(capturedOpts.headers['X-API-Key'], 'secret');
  assert.equal(capturedOpts.redirect, 'error', 'SSRF guard survives adding headers');
});

test('json_api: config.timeoutMs reaches the transport on the single-shot GET path', async () => {
  let capturedOpts;
  const ctx = { fetchJson: async (_url, opts) => { capturedOpts = opts; return { jobs: [] }; } };
  const config = { ...GREENHOUSE_RECIPE, timeoutMs: 12_000 };
  await fetchJsonApi({ name: 'Acme', careers_url: 'https://boards.greenhouse.io/acme' }, ctx, config);
  assert.equal(capturedOpts.timeoutMs, 12_000);
});

test('json_api: absent config.headers/timeoutMs produces byte-identical GET options (no regression)', async () => {
  let capturedOpts;
  const ctx = { fetchJson: async (_url, opts) => { capturedOpts = opts; return { jobs: [] }; } };
  await fetchJsonApi({ name: 'Acme', careers_url: 'https://boards.greenhouse.io/acme' }, ctx, GREENHOUSE_RECIPE);
  assert.deepEqual(capturedOpts, { redirect: 'error' }, 'no headers key, no timeoutMs key — exactly what the engine sent before this capability existed');
});

test('json_api: config.headers merge precedence — strategy-required headers win over recipe headers on key clash', async () => {
  const { MEITUAN_RECIPE_CONFIG } = await import('../../providers/_meituan-recipe.mjs');
  let capturedOpts;
  const config = { ...MEITUAN_RECIPE_CONFIG, headers: { 'content-type': 'text/plain', 'X-Custom': 'yes' } };
  const ctx = {
    fetchJson: async (_url, opts) => {
      if (!capturedOpts) capturedOpts = opts;
      return { data: { result: [] } };
    },
  };
  await fetchJsonApi({ name: '美团', careers_url: 'https://zhaopin.meituan.com/web/social' }, ctx, config);
  assert.equal(capturedOpts.headers['content-type'], 'application/json', 'POST protocol content-type is never overridable by recipe headers');
  assert.equal(capturedOpts.headers['X-Custom'], 'yes', 'a non-clashing recipe header still merges through');
});

test('json_api: config.headers/timeoutMs reach the POST body-path transport call (keywordPaged)', async () => {
  const { MEITUAN_RECIPE_CONFIG } = await import('../../providers/_meituan-recipe.mjs');
  let capturedOpts;
  const config = { ...MEITUAN_RECIPE_CONFIG, headers: { 'X-API-Key': 'secret' }, timeoutMs: 9_000 };
  const ctx = {
    fetchJson: async (_url, opts) => {
      if (!capturedOpts) capturedOpts = opts;
      return { data: { result: [] } };
    },
  };
  await fetchJsonApi({ name: '美团', careers_url: 'https://zhaopin.meituan.com/web/social' }, ctx, config);
  assert.equal(capturedOpts.headers['X-API-Key'], 'secret');
  assert.equal(capturedOpts.timeoutMs, 9_000);
  assert.equal(capturedOpts.redirect, 'error', 'SSRF guard survives on the POST path too');
});

test('json_api: config.headers reach the htmlEmbeddedJson fetchText call', async () => {
  const nextData = JSON.stringify({ props: { pageProps: { jobs: [] } } });
  let capturedOpts;
  const ctx = { fetchText: async (_url, opts) => { capturedOpts = opts; return `<script id="__NEXT_DATA__" type="application/json">${nextData}</script>`; } };
  const config = {
    allowedHosts: ['acme.example'],
    directUrlField: 'careers_url',
    arrayPath: 'props.pageProps.jobs',
    fields: { title: 'title', url: 'url' },
    headers: { 'X-API-Key': 'secret' },
    timeoutMs: 5_000,
    htmlEmbeddedJson: { pattern: '<script id="__NEXT_DATA__"[^>]*>(.+?)</script>' },
  };
  await fetchJsonApi({ name: 'Acme', careers_url: 'https://acme.example/jobs' }, ctx, config);
  assert.equal(capturedOpts.headers['X-API-Key'], 'secret');
  assert.equal(capturedOpts.timeoutMs, 5_000);
});

// entryPath bodyTemplate placeholder — phenom.mjs/glints.mjs (2026-08-25).
test('json_api: keywordPaged bodyTemplate entryPath substitutes a nested per-entry value', async () => {
  let seenBody;
  const config = {
    allowedHosts: ['acme.example'],
    directUrlField: 'careers_url',
    arrayPath: 'jobs',
    fields: { title: 'title', url: 'url' },
    pagination: {
      strategy: 'keywordPaged', defaultKeywords: [''], method: 'POST', perPage: 10,
      bodyTemplate: { lang: { entryPath: 'phenom.lang', default: 'en_global' } },
    },
  };
  const ctx = { fetchJson: async (_url, opts) => { seenBody = JSON.parse(opts.body); return { jobs: [] }; } };
  await fetchJsonApi({ name: 'Acme', careers_url: 'https://acme.example/jobs', phenom: { lang: 'de_de' } }, ctx, config);
  assert.equal(seenBody.lang, 'de_de');
});

test('json_api: keywordPaged bodyTemplate entryPath falls back to default when the path is missing/null', async () => {
  const config = {
    allowedHosts: ['acme.example'], directUrlField: 'careers_url', arrayPath: 'jobs',
    fields: { title: 'title', url: 'url' },
    pagination: {
      strategy: 'keywordPaged', defaultKeywords: [''], method: 'POST', perPage: 10,
      bodyTemplate: {
        missing: { entryPath: 'phenom.lang', default: 'en_global' },
        nulled: { entryPath: 'phenom.country', default: 'global' },
      },
    },
  };
  let seenBody;
  const ctx = { fetchJson: async (_url, opts) => { seenBody = JSON.parse(opts.body); return { jobs: [] }; } };
  await fetchJsonApi({ name: 'Acme', careers_url: 'https://acme.example/jobs', phenom: { country: null } }, ctx, config);
  assert.equal(seenBody.missing, 'en_global');
  assert.equal(seenBody.nulled, 'global');
});

test('json_api: keywordPaged bodyTemplate entryPath preserves an object/array entry value and default verbatim', async () => {
  const config = {
    allowedHosts: ['acme.example'], directUrlField: 'careers_url', arrayPath: 'jobs',
    fields: { title: 'title', url: 'url' },
    pagination: {
      strategy: 'keywordPaged', defaultKeywords: [''], method: 'POST', perPage: 10,
      bodyTemplate: {
        selected_fields: { entryPath: 'phenom.selectedFields', default: {} },
        all_fields: { entryPath: 'phenom.allFields', default: ['category', 'city'] },
      },
    },
  };
  let seenBody;
  const ctx = { fetchJson: async (_url, opts) => { seenBody = JSON.parse(opts.body); return { jobs: [] }; } };
  await fetchJsonApi({ name: 'Acme', careers_url: 'https://acme.example/jobs', phenom: { selectedFields: { country: ['Germany'] } } }, ctx, config);
  assert.deepEqual(seenBody.selected_fields, { country: ['Germany'] });
  assert.deepEqual(seenBody.all_fields, ['category', 'city']); // default, entry.phenom.allFields absent
});

test('json_api: bodyTemplate without any entryPath node is byte-identical (no regression)', async () => {
  let seenBody;
  const config = {
    allowedHosts: ['acme.example'], directUrlField: 'careers_url', arrayPath: 'jobs',
    fields: { title: 'title', url: 'url' },
    pagination: {
      strategy: 'keywordPaged', defaultKeywords: [''], method: 'POST', perPage: 10,
      bodyTemplate: { searchQuery: '', filter: {}, page: '{page}' },
    },
  };
  const ctx = { fetchJson: async (_url, opts) => { seenBody = JSON.parse(opts.body); return { jobs: [] }; } };
  await fetchJsonApi({ name: 'Acme', careers_url: 'https://acme.example/jobs' }, ctx, config);
  assert.deepEqual(seenBody, { searchQuery: '', filter: {}, page: 1 });
});

// offsetParam GET pagination — smartrecruiters.mjs (2026-08-25).
test('json_api: shortPage config.pagination.offsetParam sends a 0-based row offset instead of a page index', async () => {
  const capturedUrls = [];
  const config = {
    allowedHosts: ['acme.example'], directUrlField: 'careers_url', arrayPath: 'content',
    fields: { title: 'name', url: 'id' },
    pagination: { strategy: 'shortPage', offsetParam: 'offset', perPageParam: 'limit', perPage: 2, startPage: 1 },
  };
  const pages = [
    { content: [{ id: '1', name: 'A' }, { id: '2', name: 'B' }] },
    { content: [{ id: '3', name: 'C' }] }, // short page → stop
  ];
  let call = 0;
  const ctx = { fetchJson: async (url) => { capturedUrls.push(url); return pages[call++]; } };
  const jobs = await fetchJsonApi({ name: 'Acme', careers_url: 'https://acme.example/jobs' }, ctx, config);
  assert.equal(jobs.length, 3);
  assert.match(capturedUrls[0], /[?&]offset=0(&|$)/);
  assert.match(capturedUrls[1], /[?&]offset=2(&|$)/);
  assert.ok(!capturedUrls[0].includes('page='));
});

test('json_api: shortPage without offsetParam keeps sending the raw page index (no regression)', async () => {
  const capturedUrls = [];
  const config = {
    allowedHosts: ['acme.example'], directUrlField: 'careers_url', arrayPath: 'content',
    fields: { title: 'name', url: 'id' },
    pagination: { strategy: 'shortPage', perPage: 2 },
  };
  const ctx = { fetchJson: async (url) => { capturedUrls.push(url); return { content: [] }; } };
  await fetchJsonApi({ name: 'Acme', careers_url: 'https://acme.example/jobs' }, ctx, config);
  assert.match(capturedUrls[0], /[?&]page=1(&|$)/);
});

// entryParamsPath / dedupStop / jsonQueryParam / offsetBase — GET-offset
// pagination cluster completion kit (amazon/oraclecloud/beesite session,
// 2026-08-25). Rescoped item #3 from the adversarial review.
test('json_api: shortPage config.pagination.entryParamsPath passes an entry config block through as query params, arrays bracket-encoded, entry overrides extraParams defaults', async () => {
  const capturedUrls = [];
  const config = {
    allowedHosts: ['acme.example'], directUrlField: 'careers_url', arrayPath: 'jobs',
    fields: { title: 'title', url: 'url' },
    pagination: {
      strategy: 'shortPage', perPage: 2,
      extraParams: { base_query: '', sort: 'recent' },
      entryParamsPath: 'amazon',
    },
  };
  const ctx = { fetchJson: async (url) => { capturedUrls.push(url); return { jobs: [] }; } };
  await fetchJsonApi(
    { name: 'Acme', careers_url: 'https://acme.example/jobs', amazon: { base_query: 'ml', category: ['a', 'b'] } },
    ctx, config,
  );
  assert.match(capturedUrls[0], /base_query=ml/); // entry overrides the static default
  assert.match(capturedUrls[0], /sort=recent/); // default kept when entry doesn't set it
  assert.match(capturedUrls[0], /category\[\]=a/);
  assert.match(capturedUrls[0], /category\[\]=b/);
});

test('json_api: shortPage without entryParamsPath is byte-identical (no regression)', async () => {
  const capturedUrls = [];
  const config = {
    allowedHosts: ['acme.example'], directUrlField: 'careers_url', arrayPath: 'jobs',
    fields: { title: 'title', url: 'url' },
    pagination: { strategy: 'shortPage', perPage: 2, extraParams: { status: 'PUBLIC' } },
  };
  const ctx = { fetchJson: async (url) => { capturedUrls.push(url); return { jobs: [] }; } };
  await fetchJsonApi({ name: 'Acme', careers_url: 'https://acme.example/jobs', amazon: { base_query: 'ml' } }, ctx, config);
  assert.equal(capturedUrls[0], 'https://acme.example/jobs?status=PUBLIC&page=1');
});

test('json_api: shortPage config.pagination.dedupStop halts once a page contributes zero new (by-url) rows', async () => {
  let calls = 0;
  const config = {
    allowedHosts: ['acme.example'], directUrlField: 'careers_url', arrayPath: 'jobs',
    fields: { title: 'title', url: 'url' },
    pagination: { strategy: 'shortPage', perPage: 2, dedupStop: true, maxPagesDefault: 20 },
  };
  const stuckPage = { jobs: [{ title: 'A', url: 'https://acme.example/a' }, { title: 'B', url: 'https://acme.example/b' }] };
  const ctx = { fetchJson: async () => { calls++; return stuckPage; } }; // same page forever
  const jobs = await fetchJsonApi({ name: 'Acme', careers_url: 'https://acme.example/jobs' }, ctx, config);
  assert.equal(calls, 2); // 1st page collected, 2nd page repeats it and stops
  assert.equal(jobs.length, 2);
});

test('json_api: shortPage without dedupStop keeps concatenating duplicate rows across pages (no regression)', async () => {
  const config = {
    allowedHosts: ['acme.example'], directUrlField: 'careers_url', arrayPath: 'jobs',
    fields: { title: 'title', url: 'url' },
    pagination: { strategy: 'shortPage', perPage: 2, maxPagesDefault: 2 },
  };
  const page = { jobs: [{ title: 'A', url: 'https://acme.example/a' }, { title: 'B', url: 'https://acme.example/b' }] };
  const ctx = { fetchJson: async () => page };
  const jobs = await fetchJsonApi({ name: 'Acme', careers_url: 'https://acme.example/jobs' }, ctx, config);
  assert.equal(jobs.length, 4); // maxPagesDefault cap reached, no dedup — same as before dedupStop existed
});

test('json_api: shortPage config.pagination.jsonQueryParam builds one JSON query param via bodyTemplate (GET, not POST)', async () => {
  const capturedUrls = [];
  const config = {
    allowedHosts: ['acme.example'], directUrlField: 'careers_url', arrayPath: 'items',
    fields: { title: 'title', url: 'url' },
    pagination: {
      strategy: 'shortPage', perPage: 100, startPage: 0, offsetBase: 1,
      jsonQueryParam: 'data',
      bodyTemplate: { FirstItem: '{offset}', CountItem: '{perPage}', Lang: { entryPath: 'beesite.languageCode', default: 'EN' } },
    },
  };
  const ctx = { fetchJson: async (url) => { capturedUrls.push(url); return { items: [] }; } };
  await fetchJsonApi({ name: 'MB', careers_url: 'https://acme.example/jobs', beesite: { languageCode: 'DE' } }, ctx, config);
  const [urlStr] = capturedUrls;
  assert.match(urlStr, /\?data=/);
  const decoded = JSON.parse(decodeURIComponent(urlStr.split('?data=')[1]));
  assert.deepEqual(decoded, { FirstItem: 1, CountItem: 100, Lang: 'DE' });
});

test('json_api: shortPage without jsonQueryParam ignores bodyTemplate and keeps flat query params (no regression)', async () => {
  const capturedUrls = [];
  const config = {
    allowedHosts: ['acme.example'], directUrlField: 'careers_url', arrayPath: 'items',
    fields: { title: 'title', url: 'url' },
    pagination: { strategy: 'shortPage', perPage: 10, bodyTemplate: { should: 'be-ignored' } },
  };
  const ctx = { fetchJson: async (url) => { capturedUrls.push(url); return { items: [] }; } };
  await fetchJsonApi({ name: 'Acme', careers_url: 'https://acme.example/jobs' }, ctx, config);
  assert.equal(capturedUrls[0], 'https://acme.example/jobs?page=1');
});
