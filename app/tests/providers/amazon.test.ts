// tests/providers/amazon.test.ts — rewritten for the json_api thin-binding
// shape (2026-08-25, amazon/oraclecloud/beesite session). Ported every
// assertion from the pre-migration hand-written-parser version, adapted to
// fetch()/parseAmazonResponse instead of the retired buildQuery/toEpochMs.
import { pass, fail, ROOT } from '../helpers.mjs';
import { join } from 'path';
import { pathToFileURL } from 'url';

console.log('\nProvider — amazon (amazon.jobs search.json, json_api recipe)');

try {
  const amazonModule = await import(pathToFileURL(join(ROOT, 'providers/amazon.ts')).href);
  const amazon = amazonModule.default;
  const { parseAmazonResponse } = amazonModule;

  if (amazon.id === 'amazon') pass('amazon.id is "amazon"');
  else fail(`amazon.id is ${JSON.stringify(amazon.id)}`);

  // detect() — host match, not path-spoof, https + non-string safe
  if (amazon.detect({ name: 'X', careers_url: 'https://www.amazon.jobs/en/search' })) pass('amazon.detect() claims an amazon.jobs URL');
  else fail('amazon.detect() should claim amazon.jobs');
  if (amazon.detect({ name: 'X', careers_url: 'https://evil.example/www.amazon.jobs/x' }) === null) pass('amazon.detect() rejects a path-spoofed URL');
  else fail('amazon.detect() must reject path-spoofed URLs');
  if (amazon.detect({ name: 'X', careers_url: 42 }) === null) pass('amazon.detect() returns null for non-string careers_url');
  else fail('amazon.detect() should return null for non-string careers_url');

  // detect() names the one global board, not the posting URL (Issue #249).
  for (const url of ['https://www.amazon.jobs/en/jobs/111/automation-engineer', 'https://amazon.jobs/en/jobs/222/sde', 'https://eu.amazon.jobs/x']) {
    const endpoint = amazon.detect({ name: 'X', careers_url: url })?.url;
    if (endpoint === 'https://www.amazon.jobs/en/search.json') pass(`amazon.detect() maps ${url} to the board endpoint`);
    else fail(`amazon.detect(${url}) returned ${JSON.stringify(endpoint)}`);
  }

  // parseAmazonResponse — pure mapper over one page.
  const sample = {
    jobs: [
      { title: '  Automation Engineer  ', job_path: '/en/jobs/111/automation-engineer', normalized_location: 'Erfurt, Thuringia, DEU', posted_date: 'July 1, 2026', updated_time: '10 minutes', company_name: 'Amazon' },
      { title: 'SDE', job_path: 'https://www.amazon.jobs/en/jobs/222/sde', location: 'Berlin, DEU', posted_date: 'June 29, 2026' },
      { title: 'No Path', normalized_location: 'X' }, // dropped — no job_path, requireUrl defaults true
    ],
  };
  const jobs = parseAmazonResponse(sample, 'Amazon');
  if (jobs.length === 2) pass('parseAmazonResponse maps valid jobs, drops job_path-less entries');
  else fail(`parseAmazonResponse returned ${jobs.length} jobs, expected 2`);

  const j1 = jobs.find((j) => j.url.includes('/111/'));
  if (j1 && j1.title === 'Automation Engineer') pass('parseAmazonResponse trims the title');
  else fail(`title wrong: ${JSON.stringify(j1 && j1.title)}`);
  if (j1 && j1.url === 'https://www.amazon.jobs/en/jobs/111/automation-engineer') pass('parseAmazonResponse builds an absolute URL from a relative job_path (rootRelativeOrigin)');
  else fail(`url wrong: ${JSON.stringify(j1 && j1.url)}`);
  if (j1 && j1.location === 'Erfurt, Thuringia, DEU') pass('parseAmazonResponse reads normalized_location');
  else fail(`location wrong: ${JSON.stringify(j1 && j1.location)}`);
  if (j1 && j1.postedAt === Date.parse('July 1, 2026')) pass('parseAmazonResponse parses posted_date (ignores relative updated_time)');
  else fail(`postedAt wrong: ${JSON.stringify(j1 && j1.postedAt)}`);
  if (j1 && j1.company === 'Amazon') pass('parseAmazonResponse reads company_name');
  else fail(`company wrong: ${JSON.stringify(j1 && j1.company)}`);

  const j2 = jobs.find((j) => j.url.includes('/222/'));
  if (j2 && j2.url === 'https://www.amazon.jobs/en/jobs/222/sde') pass('parseAmazonResponse keeps an already-absolute job_path');
  else fail(`absolute url wrong: ${JSON.stringify(j2 && j2.url)}`);
  if (j2 && j2.location === 'Berlin, DEU') pass('parseAmazonResponse falls back to location when normalized_location is absent');
  else fail(`fallback location wrong: ${JSON.stringify(j2 && j2.location)}`);

  // fetch() with a mock ctx — captures request URLs to assert entryParamsPath
  // bracket-array encoding, offsetParam paging, and dedupStop.
  const calls = [];
  const page1 = { jobs: Array.from({ length: 100 }, (_, i) => ({ title: `Role ${i}`, job_path: `/en/jobs/${i}/role-${i}` })) };
  const page2 = { jobs: [{ title: 'Last', job_path: '/en/jobs/999/last' }] };
  const mockCtx = {
    transport: 'http',
    async fetchJson(url) { calls.push(url); return calls.length === 1 ? page1 : calls.length === 2 ? page2 : { jobs: [] }; },
    async fetchText() { return ''; },
  };
  const pagedJobs = await amazon.fetch({ name: 'Amazon', amazon: { normalized_country_code: ['DEU'], base_query: 'engineer' } }, mockCtx);

  if (calls[0] && calls[0].includes('normalized_country_code[]=DEU')) pass('amazon.fetch bracket-encodes array facets via entryParamsPath (normalized_country_code[]=DEU)');
  else fail(`facet encoding wrong: ${calls[0]}`);
  if (calls[0] && calls[0].includes('base_query=engineer')) pass('amazon.fetch lets the entry override the base_query default');
  else fail(`base_query override wrong: ${calls[0]}`);
  if (calls[0] && calls[0].includes('loc_query=') && calls[0].includes('sort=recent')) pass('amazon.fetch keeps the loc_query/sort defaults when the entry does not set them');
  else fail(`defaults wrong: ${calls[0]}`);
  if (calls[0] && calls[0].includes('result_limit=100') && calls[0].includes('offset=0')) pass('amazon.fetch requests result_limit=100 and starts offset at 0');
  else fail(`pagination params wrong: ${calls[0]}`);
  if (calls[1] && calls[1].includes('offset=100')) pass('amazon.fetch advances offset by result_limit on page 2');
  else fail(`offset advance wrong: ${calls[1]}`);
  if (calls.length === 2 && pagedJobs.length === 101) pass('amazon.fetch stops on a short page (2 requests, 101 total)');
  else fail(`pagination: calls=${calls.length}, total=${pagedJobs.length} (expected 2 / 101)`);

  // dedupStop: a board that ignores offset and re-serves the same page must
  // stop instead of looping to the max-pages cap.
  let stuckCalls = 0;
  const stuckCtx = {
    transport: 'http',
    async fetchJson() { stuckCalls++; return page1; }, // always the same 100 jobs, regardless of offset
    async fetchText() { return ''; },
  };
  const stuckJobs = await amazon.fetch({ name: 'Stuck' }, stuckCtx);
  if (stuckCalls === 2 && stuckJobs.length === 100) pass('amazon.fetch dedupStop halts after one repeated page instead of looping to the cap');
  else fail(`dedupStop: calls=${stuckCalls}, total=${stuckJobs.length} (expected 2 requests / 100 jobs)`);
} catch (e) {
  fail(`amazon provider tests crashed: ${e.message}`);
}
