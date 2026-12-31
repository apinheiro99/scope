// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapItems, fetchRssFeed } from '../../adapter-families/rss-feed.mjs';
import { JOBSPRESSO_RECIPE } from '../../providers/jobspresso.mjs';
import { NODESK_RECIPE } from '../../providers/nodesk.mjs';
import { WWR_RECIPE } from '../../providers/weworkremotely.mjs';
import { LARAJOBS_RECIPE } from '../../providers/larajobs.mjs';
import { HIGHEREDJOBS_RECIPE } from '../../providers/higheredjobs.mjs';
import { TEAMTAILOR_RECIPE } from '../../providers/teamtailor.mjs';
import { CRYPTOCURRENCYJOBS_RECIPE } from '../../providers/cryptocurrencyjobs.mjs';

const FEED = `<rss><channel>
<item><title>Backend Engineer at Acme</title><link>https://jobspresso.co/job/1</link><pubDate>Mon, 01 Jan 2024 00:00:00 GMT</pubDate><job_listing:company>Acme</job_listing:company><job_listing:location>Remote</job_listing:location></item>
<item><title>No URL Role</title><link></link></item>
</channel></rss>`;

test('mapItems: companyTag recipe (jobspresso shape) maps fields and drops URL-less rows', () => {
  const jobs = mapItems(FEED, JOBSPRESSO_RECIPE, {});
  assert.equal(jobs.length, 1);
  assert.deepEqual(jobs[0], {
    title: 'Backend Engineer at Acme',
    company: 'Acme',
    location: 'Remote',
    url: 'https://jobspresso.co/job/1',
    postedAt: Date.parse('Mon, 01 Jan 2024 00:00:00 GMT'),
  });
});

test('mapItems: titleSplit "at" (nodesk shape) splits title and falls back to companyDefault', () => {
  const feed = `<rss><channel><item><title>Engineer at Beta Corp</title><link>https://nodesk.co/remote-jobs/1</link></item>
  <item><title>Solo Role</title><link>https://nodesk.co/remote-jobs/2</link></item></channel></rss>`;
  const jobs = mapItems(feed, NODESK_RECIPE, {});
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].title, 'Engineer');
  assert.equal(jobs[0].company, 'Beta Corp');
  assert.equal(jobs[1].title, 'Solo Role');
  assert.equal(jobs[1].company, 'NoDesk');
});

test('mapItems: companyTag as an ordered list (larajobs shape) tries each tag in order', () => {
  const feed = `<rss><channel>
<item><title>Full-Stack Dev</title><link>https://larajobs.com/job/1</link><job:company>Acme PHP</job:company><dc:creator>Fallback Co</dc:creator></item>
<item><title>Backend Dev</title><link>https://larajobs.com/job/2</link><dc:creator>Only Creator Co</dc:creator></item>
<item><title>Frontend Dev</title><link>https://larajobs.com/job/3</link></item>
</channel></rss>`;
  const jobs = mapItems(feed, LARAJOBS_RECIPE, {});
  assert.equal(jobs.length, 3);
  assert.equal(jobs[0].company, 'Acme PHP');
  assert.equal(jobs[1].company, 'Only Creator Co');
  assert.equal(jobs[2].company, 'LaraJobs');
});

test('mapItems: titleSplit "colon" (wwr shape) splits and tries location tag fallback list', () => {
  const feed = `<rss><channel><item><title>Gamma Inc: Designer</title><link>https://weworkremotely.com/remote-jobs/1</link><category>Design</category></item></channel></rss>`;
  const jobs = mapItems(feed, WWR_RECIPE, {});
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].company, 'Gamma Inc');
  assert.equal(jobs[0].title, 'Designer');
  assert.equal(jobs[0].location, 'Design');
});

test('mapItems: off-host / non-https links are dropped', () => {
  const feed = `<rss><channel><item><title>X at Y</title><link>http://evil.com/x</link></item></channel></rss>`;
  assert.equal(mapItems(feed, JOBSPRESSO_RECIPE, {}).length, 0);
});

test('mapItems: non-string input returns empty array, no crash', () => {
  assert.deepEqual(mapItems(null, JOBSPRESSO_RECIPE, {}), []);
});

test('fetchRssFeed: pins request to configured feedUrl with redirect:"error"', async () => {
  let seen;
  const ctx = { fetchText: async (url, opts) => { seen = { url, opts }; return FEED; } };
  const jobs = await fetchRssFeed({}, ctx, JOBSPRESSO_RECIPE);
  assert.equal(seen.url, JOBSPRESSO_RECIPE.feedUrl);
  assert.equal(seen.opts.redirect, 'error');
  assert.equal(jobs.length, 1);
});

test('fetchRssFeed: rejects an untrusted-host feedUrl before fetching', async () => {
  const ctx = { fetchText: async () => { throw new Error('should not be called'); } };
  await assert.rejects(
    () => fetchRssFeed({}, ctx, { ...JOBSPRESSO_RECIPE, feedUrl: 'https://evil.com/feed' }),
    /untrusted hostname/,
  );
});

test('mapItems: descriptionSplit (higheredjobs shape) parses "Company (City, ST)" into company+location', () => {
  const feed = `<rss><channel>
<item><title>Director</title><link>https://www.higheredjobs.com/x/1</link><description>Curry College (Milton, MA)</description></item>
<item><title>Dean</title><link>https://www.higheredjobs.com/x/2</link><description>State University System Office</description></item>
</channel></rss>`;
  const jobs = mapItems(feed, HIGHEREDJOBS_RECIPE, {});
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].company, 'Curry College');
  assert.equal(jobs[0].location, 'Milton, MA');
  assert.equal(jobs[1].company, 'State University System Office');
  assert.equal(jobs[1].location, '');
});

test('fetchRssFeed: feedUrlTemplate derives the feed URL from an entry field (higheredjobs shape)', async () => {
  let seen;
  const ctx = { fetchText: async (url) => { seen = url; return '<rss><channel></channel></rss>'; } };
  await fetchRssFeed({ cat_id: 64 }, ctx, HIGHEREDJOBS_RECIPE);
  assert.equal(seen, 'https://www.higheredjobs.com/rss/categoryFeed.cfm?catID=64');
});

test('fetchRssFeed: feedUrlTemplate falls back to feedUrlDefault when the entry field is absent', async () => {
  let seen;
  const ctx = { fetchText: async (url) => { seen = url; return '<rss><channel></channel></rss>'; } };
  await fetchRssFeed({}, ctx, HIGHEREDJOBS_RECIPE);
  assert.equal(seen, 'https://www.higheredjobs.com/rss/categoryFeed.cfm?catID=68');
});

test('fetchRssFeed: feedUrlFromEntryHost derives the feed URL from the entry own host (teamtailor shape)', async () => {
  let seen;
  const ctx = { fetchText: async (url, opts) => { seen = { url, opts }; return '<rss><channel></channel></rss>'; } };
  await fetchRssFeed({ careers_url: 'https://podimo.teamtailor.com/jobs' }, ctx, TEAMTAILOR_RECIPE);
  assert.equal(seen.url, 'https://podimo.teamtailor.com/jobs.rss');
  assert.equal(seen.opts.redirect, 'error');
});

test('fetchRssFeed: hostPattern + explicitProviderId reject an auto-detected off-pattern host', async () => {
  const ctx = { fetchText: async () => { throw new Error('should not be called'); } };
  await assert.rejects(
    () => fetchRssFeed({ careers_url: 'https://careers.podimo.com/jobs' }, ctx, TEAMTAILOR_RECIPE),
    /untrusted hostname/,
  );
});

test('fetchRssFeed: hostPattern + explicitProviderId allow a branded host when entry.provider matches', async () => {
  let seen;
  const ctx = { fetchText: async (url) => { seen = url; return '<rss><channel></channel></rss>'; } };
  await fetchRssFeed({ provider: 'teamtailor', careers_url: 'https://careers.podimo.com/jobs' }, ctx, TEAMTAILOR_RECIPE);
  assert.equal(seen, 'https://careers.podimo.com/jobs.rss');
});

test('mapItems: locationCityCountry joins city+country, falls back to remoteLiteral when place is empty', () => {
  const feed = `<rss><channel>
<item><title>A</title><link>https://x.com/1</link><tt:city>Oslo</tt:city><tt:country>Norway</tt:country></item>
<item><title>B</title><link>https://x.com/2</link><remoteStatus>fully</remoteStatus></item>
<item><title>C</title><link>https://x.com/3</link><remoteStatus>onsite</remoteStatus></item>
</channel></rss>`;
  const jobs = mapItems(feed, TEAMTAILOR_RECIPE, {});
  assert.equal(jobs[0].location, 'Oslo, Norway');
  assert.equal(jobs[1].location, 'Remote');
  assert.equal(jobs[2].location, '');
});

test('mapItems: urlHostUnrestricted keeps a branded-domain job link (teamtailor shape)', () => {
  const feed = `<rss><channel><item><title>X</title><link>https://careers.podimo.com/jobs/1</link></item></channel></rss>`;
  const jobs = mapItems(feed, TEAMTAILOR_RECIPE, {});
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].url, 'https://careers.podimo.com/jobs/1');
});

test('mapItems: fields.url as an ordered list falls back to <guid> when <link> is absent (cryptocurrencyjobs shape)', () => {
  const feed = `<rss><channel><item><title>Solidity Engineer at Beta Labs</title><guid>https://cryptocurrencyjobs.co/beta-solidity/</guid></item></channel></rss>`;
  const jobs = mapItems(feed, CRYPTOCURRENCYJOBS_RECIPE, {});
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].url, 'https://cryptocurrencyjobs.co/beta-solidity/');
});

test('mapItems: locationLiteral fills location when no location source produced one (cryptocurrencyjobs shape)', () => {
  const feed = `<rss><channel><item><title>Backend Engineer at Acme</title><link>https://cryptocurrencyjobs.co/1</link></item></channel></rss>`;
  const jobs = mapItems(feed, CRYPTOCURRENCYJOBS_RECIPE, {});
  assert.equal(jobs[0].location, 'Remote');
});

test('mapItems: descriptionField copies the tag verbatim into output.description, omitted when absent', () => {
  const feed = `<rss><channel>
<item><title>A at Co</title><link>https://cryptocurrencyjobs.co/1</link><description>JD text here</description></item>
<item><title>B at Co</title><link>https://cryptocurrencyjobs.co/2</link></item>
</channel></rss>`;
  const jobs = mapItems(feed, CRYPTOCURRENCYJOBS_RECIPE, {});
  assert.equal(jobs[0].description, 'JD text here');
  assert.equal('description' in jobs[1], false);
});

test('mapItems: doubleDecodeEntities runs entity-decoding twice (cryptocurrencyjobs feed double-encodes at the source)', () => {
  const feed = `<rss><channel><item><title>Social Media &amp;amp; Growth Lead at Acme</title><link>https://cryptocurrencyjobs.co/1</link></item></channel></rss>`;
  const jobs = mapItems(feed, CRYPTOCURRENCYJOBS_RECIPE, {});
  assert.equal(jobs[0].title, 'Social Media & Growth Lead');
});
