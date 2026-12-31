// tests/providers/phenom.test.mjs — Phenom People CareerConnect widgets API,
// migrated onto the json_api adapter family (see providers/_phenom-recipe.mjs).
//
// Dropped vs the legacy hand-written provider's test suite (not silently —
// see _phenom-recipe.mjs's "Known limitations"): per-page retry-then-recover
// and non-retryable-4xx-vs-5xx distinctions. keywordPaged has no per-page
// retry at all (only emptyRetries, for an EMPTY page, distinct from a fetch
// error) — a transient page failure now returns whatever was already
// collected via partialFailureTolerance instead of retrying and continuing.
// This is a real (non-cosmetic) behavior change, accepted because zero live
// phenom entries exist today (same zero-live-entry caveat as tkms/
// nofluffjobs/arbeitsagentur/rippling/smartrecruiters).
import { pass, fail, ROOT, captureConsoleErrors } from '../helpers.mjs';
import { join } from 'path';
import { pathToFileURL } from 'url';

console.log('\nProvider — phenom (Phenom People CareerConnect widgets API)');
try {
  const phenomModule = await import(pathToFileURL(join(ROOT, 'providers/phenom.mjs')).href);
  const phenom = phenomModule.default;
  const { parseRefineSearchResponse } = phenomModule;

  if (phenom.id === 'phenom') pass('phenom.id is "phenom"');
  else fail(`phenom.id is ${JSON.stringify(phenom.id)}`);

  if (typeof phenom.detect !== 'function') pass('phenom has no detect() — always selected via explicit provider: phenom');
  else fail('phenom should not define detect()');

  // parseRefineSearchResponse — id/title required; URL from origin+jobId+slug
  // (urlPrefix pinned to 'global/en', see _phenom-recipe.mjs), jobId percent-encoded.
  const phJson = { refineSearch: { status: 200, totalHits: 42, data: { jobs: [
    { jobId: '98098', title: 'Sr Analyst', location: 'France', postedDate: '2026-05-07T18:25:30.000+0000' },
    { jobId: '', title: 'No id — dropped' },
    { jobId: '5', title: '' },
    { jobId: '12/34', title: 'Slash Id' },
  ] } } };
  const entry = { name: 'ExampleCo', careers_url: 'https://careers.exampleco.com' };
  const phRows = parseRefineSearchResponse(phJson, entry);
  if (phRows.length === 2) pass('parseRefineSearchResponse drops id-less and title-less records');
  else fail(`parseRefineSearchResponse row count wrong: ${phRows.length}`);
  if (phRows[0]?.url === 'https://careers.exampleco.com/global/en/job/98098/Sr-Analyst') {
    pass('parseRefineSearchResponse builds the {root}/global/en/job/{id}/{slug} URL');
  } else {
    fail(`parseRefineSearchResponse url wrong: ${JSON.stringify(phRows[0]?.url)}`);
  }
  if (phRows[1]?.url === 'https://careers.exampleco.com/global/en/job/12%2F34/Slash-Id') {
    pass('parseRefineSearchResponse percent-encodes a jobId path segment');
  } else {
    fail(`parseRefineSearchResponse encoding wrong: ${JSON.stringify(phRows[1]?.url)}`);
  }
  if (phRows[0]?.location === 'France' && phRows[0]?.postedAt === Date.parse('2026-05-07T18:25:30.000+0000')) {
    pass('parseRefineSearchResponse maps location and postedAt (ISO instant)');
  } else {
    fail(`parseRefineSearchResponse location/postedAt wrong: ${JSON.stringify({ location: phRows[0]?.location, postedAt: phRows[0]?.postedAt })}`);
  }

  // decodeHtmlEntities: titles arrive HTML-escaped/tag-wrapped.
  const escapedRows = parseRefineSearchResponse(
    { refineSearch: { data: { jobs: [{ jobId: '1', title: 'R&amp;D <b>Engineer</b>' }] } } },
    entry,
  );
  if (escapedRows[0]?.title === 'R&D Engineer') pass('parseRefineSearchResponse decodes HTML entities and strips tags in the title');
  else fail(`decodeHtmlEntities wrong: ${JSON.stringify(escapedRows[0]?.title)}`);

  // location fallback chain: location || cityStateCountry || cityState, else
  // assemble from city/state/country.
  const locRows = parseRefineSearchResponse(
    { refineSearch: { data: { jobs: [
      { jobId: '1', title: 'A', cityStateCountry: 'Berlin, DE' },
      { jobId: '2', title: 'B', city: 'Munich', state: 'Bavaria', country: 'Germany' },
    ] } } },
    entry,
  );
  if (locRows[0]?.location === 'Berlin, DE' && locRows[1]?.location === 'Munich, Bavaria, Germany') {
    pass('parseRefineSearchResponse falls back cityStateCountry, then assembles city/state/country');
  } else {
    fail(`location fallback wrong: ${JSON.stringify(locRows.map((r) => r.location))}`);
  }

  // fetch() — paginates via from/size until totalPath, dedups by url, sends
  // the entryPath-substituted body (lang/country/selected_fields defaults
  // and overrides), 0-based page counter (from = page * 100).
  const mkJob = (id) => ({ jobId: String(id), title: `Job ${id}`, location: 'Germany', postedDate: '2026-05-07T18:25:30.000+0000' });
  const phPage = (ids) => ({ refineSearch: { status: 200, totalHits: 150, data: { jobs: ids.map(mkJob) } } });
  const phPages = [phPage(Array.from({ length: 100 }, (_, i) => i + 1)), phPage([100, 101, 102])];
  let phCalls = 0;
  let seenBodies = [];
  const phCtx = {
    sleep: async () => {},
    fetchJson: async (url, opts) => {
      const b = JSON.parse(opts.body);
      seenBodies.push(b);
      if (b.from !== phCalls * 100) throw new Error('bad from offset');
      return phPages[phCalls++] ?? phPage([]);
    },
  };
  const phJobs = await phenom.fetch(
    { name: 'ExampleCo', careers_url: 'https://careers.exampleco.com', phenom: { selectedFields: { country: ['Germany'] } } },
    phCtx,
  );
  if (phJobs.length === 102 && phCalls === 2 && new Set(phJobs.map((j) => j.url)).size === 102) {
    pass('phenom.fetch() paginates via from/size (totalPath) and dedups across pages');
  } else {
    fail(`phenom.fetch() returned ${phJobs.length} jobs after ${phCalls} calls`);
  }
  if (seenBodies[0]?.selected_fields?.country?.[0] === 'Germany' && seenBodies[0]?.lang === 'en_global' && seenBodies[0]?.country === 'global') {
    pass('phenom.fetch() forwards phenom.selectedFields (entryPath) and defaults lang/country');
  } else {
    fail(`phenom.fetch() body defaults/overrides wrong: ${JSON.stringify(seenBodies[0])}`);
  }

  // entryPath overrides: a tenant setting phenom.lang/country gets them
  // substituted verbatim instead of the default.
  let overrideBody = null;
  await phenom.fetch(
    { name: 'DE Co', careers_url: 'https://careers.deco.com', phenom: { lang: 'de_de', country: 'de' } },
    { sleep: async () => {}, fetchJson: async (url, opts) => { overrideBody = JSON.parse(opts.body); return phPage([]); } },
  );
  if (overrideBody?.lang === 'de_de' && overrideBody?.country === 'de') {
    pass('phenom.fetch() substitutes phenom.lang/country overrides via entryPath');
  } else {
    fail(`entryPath override wrong: ${JSON.stringify(overrideBody)}`);
  }

  // fetch() — a mid-scan failure preserves jobs already collected (partialFailureTolerance).
  let partialCalls = 0;
  const partialCtx = {
    sleep: async () => {},
    fetchJson: async () => {
      partialCalls++;
      if (partialCalls === 1) return phPage(Array.from({ length: 100 }, (_, i) => i + 1));
      throw new Error('network blip on page 2');
    },
  };
  const { result: partialJobs } = await captureConsoleErrors(() =>
    phenom.fetch({ name: 'ExampleCo', careers_url: 'https://careers.exampleco.com' }, partialCtx));
  if (partialJobs.length === 100 && partialCalls === 2) {
    pass('phenom.fetch() preserves jobs from earlier pages when a later page fetch fails (partialFailureTolerance)');
  } else {
    fail(`phenom.fetch() partial-failure handling wrong: ${partialJobs.length} jobs after ${partialCalls} calls`);
  }

  // fetch() — a failure on the FIRST page (nothing collected yet) rethrows.
  let firstFailCalls = 0;
  let firstFailThrew = false;
  await captureConsoleErrors(async () => {
    try {
      await phenom.fetch({ name: 'DeadCo', careers_url: 'https://careers.deadco.com' }, {
        sleep: async () => {},
        fetchJson: async () => { firstFailCalls++; throw new Error('dead board'); },
      });
    } catch { firstFailThrew = true; }
  });
  if (firstFailThrew && firstFailCalls === 1) {
    pass('phenom.fetch() rethrows when the first page never succeeds (no silent empty result)');
  } else {
    fail(`phenom.fetch() first-page-failure handling wrong: threw=${firstFailThrew} calls=${firstFailCalls}`);
  }

  // fetch() pagination cap — an inflated totalHits must not trigger unbounded
  // requests (DEFAULT_MAX_PAGES = 20, i.e. 2,000 postings).
  let hugeCalls = 0;
  const hugeJobs = await phenom.fetch({ name: 'HugeCo', careers_url: 'https://careers.hugeco.com' }, {
    sleep: async () => {},
    fetchJson: async () => { hugeCalls++; return { refineSearch: { status: 200, totalHits: 1_000_000, data: { jobs: Array.from({ length: 100 }, (_, i) => mkJob(`${hugeCalls}-${i}`)) } } }; },
  });
  if (hugeCalls === 20 && hugeJobs.length === 2000) {
    pass('phenom.fetch() caps pagination at DEFAULT_MAX_PAGES=20 despite an inflated totalHits');
  } else {
    fail(`phenom fetch pagination cap: requests=${hugeCalls}, total=${hugeJobs.length} (expected 20/2000)`);
  }

  // fetch() pagination cap — entry.max_pages raises the cap (up to MAX_PAGES_CAP=300).
  let overriddenCalls = 0;
  const overriddenJobs = await phenom.fetch({ name: 'BigCo', careers_url: 'https://careers.bigco.com', max_pages: 50 }, {
    sleep: async () => {},
    fetchJson: async () => { overriddenCalls++; return { refineSearch: { status: 200, totalHits: 1_000_000, data: { jobs: Array.from({ length: 100 }, (_, i) => mkJob(`o${overriddenCalls}-${i}`)) } } }; },
  });
  if (overriddenCalls === 50 && overriddenJobs.length === 5000) {
    pass('phenom.fetch() honors entry.max_pages to raise the cap above the default');
  } else {
    fail(`phenom fetch max_pages override: requests=${overriddenCalls}, total=${overriddenJobs.length} (expected 50/5000)`);
  }

  // fetch() honors ctx.maxPages (verify-portals' liveness probe).
  let ctxCapCalls = 0;
  const ctxCapJobs = await phenom.fetch({ name: 'ProbeCo', careers_url: 'https://careers.probeco.com' }, {
    maxPages: 1,
    sleep: async () => {},
    fetchJson: async () => { ctxCapCalls++; return { refineSearch: { status: 200, totalHits: 1_000_000, data: { jobs: Array.from({ length: 100 }, (_, i) => mkJob(`p${ctxCapCalls}-${i}`)) } } }; },
  });
  if (ctxCapCalls === 1 && ctxCapJobs.length === 100) {
    pass('phenom.fetch() honors ctx.maxPages and stops after the first page');
  } else {
    fail(`phenom fetch ctx.maxPages: requests=${ctxCapCalls}, total=${ctxCapJobs.length} (expected 1/100)`);
  }
} catch (e) {
  fail(`phenom provider tests crashed: ${e.message}`);
}
