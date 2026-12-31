// tests/providers/tkms.test.mjs — mirrors the yourator/meituan board-wide provider tests.
// Reproduces every original assertion (pre-cutover) against the json_api thin binding.
import { pass, fail, ROOT } from '../helpers.mjs';
import { join } from 'path';
import { pathToFileURL } from 'url';

console.log('\nProvider — tkms');

try {
  const tkmsModule = await import(pathToFileURL(join(ROOT, 'providers/tkms.mjs')).href);
  const tkms = tkmsModule.default;
  const { normalizeTkmsJob } = tkmsModule;

  if (tkms.id === 'tkms') pass('tkms.id is "tkms"');
  else fail(`tkms.id is ${JSON.stringify(tkms.id)}`);

  if (tkms.detect({ careers_url: 'https://jobs.tkmsgroup.com/en' })?.url) pass('tkms.detect() accepts the real host');
  else fail('tkms.detect() should accept jobs.tkmsgroup.com');

  if (tkms.detect({ careers_url: 'https://evil.com/x.jobs.tkmsgroup.com' }) === null && tkms.detect({ careers_url: 'https://jobs.tkmsgroup.com.evil.com/x' }) === null) {
    pass('tkms.detect() rejects spoofed hosts');
  } else {
    fail('tkms.detect() should reject spoofed hosts');
  }

  // normalizeTkmsJob — id/title required; URL from origin+locale+slug+id;
  // titles decoded; locations array joined with " / "; flat city/country
  // fallback when the locations array is empty; postedAt from the
  // epoch-seconds timestamp field.
  const job = normalizeTkmsJob({
    data: {
      id: '964694',
      title: 'Schiffbauer &amp; Schweisser (m/w/d)',
      locations: [{ cityState: 'Kiel, Schleswig-Holstein' }, { cityState: 'Emden, Lower Saxony' }],
      postingDate_timestamp: 1783029600,
    },
  }, 'TKMS');
  // Slug is built from the RAW (not decoded) title field — cosmetic only,
  // the id is what actually resolves the posting, but "&amp;" survives as
  // "-amp-" in the slug instead of the decoded "-" the legacy provider
  // produced (which slugified the already-decoded title).
  if (job?.url === 'https://jobs.tkmsgroup.com/en/job/Schiffbauer-amp-Schweisser-m-w-d/964694') pass('normalizeTkmsJob builds {root}/en/job/{slug}/{value}');
  else fail(`normalizeTkmsJob url wrong: ${JSON.stringify(job)}`);
  if (job?.title === 'Schiffbauer & Schweisser (m/w/d)') pass('normalizeTkmsJob decodes HTML entities in the title');
  else fail(`normalizeTkmsJob title wrong: ${JSON.stringify(job?.title)}`);
  if (job?.location === 'Kiel, Schleswig-Holstein / Emden, Lower Saxony') pass('normalizeTkmsJob joins the locations array with " / "');
  else fail(`normalizeTkmsJob location wrong: ${JSON.stringify(job?.location)}`);
  if (job?.postedAt === 1783029600000) pass('normalizeTkmsJob reads the epoch-seconds postedAt timestamp');
  else fail(`normalizeTkmsJob postedAt wrong: ${JSON.stringify(job?.postedAt)}`);

  const flatJob = normalizeTkmsJob({ data: { id: '5', title: 'Flat Fallback', city: 'Kiel', country: 'Germany' } }, 'TKMS');
  if (flatJob?.location === 'Kiel, Germany') pass('normalizeTkmsJob falls back to flat city/country when locations is empty');
  else fail(`normalizeTkmsJob flat fallback wrong: ${JSON.stringify(flatJob?.location)}`);

  if (normalizeTkmsJob({ data: { id: '', title: 'No id' } }, 'TKMS') === null) pass('normalizeTkmsJob drops a record with no id');
  else fail('normalizeTkmsJob should drop a record with no id');
  if (normalizeTkmsJob({ data: { id: '5', title: '' } }, 'TKMS') === null) pass('normalizeTkmsJob drops a record with no title');
  else fail('normalizeTkmsJob should drop a record with no title');

  const slashJob = normalizeTkmsJob({ data: { id: '12/34', title: 'Slash Id' } }, 'TKMS');
  if (slashJob?.url === 'https://jobs.tkmsgroup.com/en/job/Slash-Id/12%2F34') pass('normalizeTkmsJob percent-encodes an id path segment');
  else fail(`normalizeTkmsJob encoding wrong: ${JSON.stringify(slashJob?.url)}`);

  // fetch — paginates 0-based via page/nextPage, dedups, sends subclient.
  const tkPage = (ids, next) => ({ totalHits: 40, nextPage: next, jobs: ids.map((i) => ({ data: { id: String(i), title: `Job ${i}`, city: 'Kiel', country: 'Germany' } })) });
  const tkPages = [tkPage([1, 2], 1), tkPage([2, 3], null)];
  let tkCalls = 0;
  let tkSawSub = null;
  const tkCtx = {
    fetchJson: async (_url, opts) => {
      const b = JSON.parse(opts.body);
      tkSawSub = b.subclient;
      if (b.page !== tkCalls) throw new Error(`bad page: ${b.page}`);
      return tkPages[tkCalls++] ?? tkPage([], null);
    },
  };
  const tkJobs = await tkms.fetch({ name: 'TKMS', careers_url: 'https://jobs.tkmsgroup.com/en' }, tkCtx);
  if (tkJobs.length === 3 && tkCalls === 2 && tkSawSub === 'tkms') pass('tkms.fetch() paginates via 0-based page/nextPage, dedups, sends subclient');
  else fail(`tkms.fetch() returned ${tkJobs.length} jobs after ${tkCalls} calls (sub=${tkSawSub})`);
} catch (e) {
  fail(`tkms provider tests crashed: ${e.message}`);
}
