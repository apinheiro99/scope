// adapter-families/html-listing.test.mjs — proves the generic engine directly
// via the two real recipe shapes (hecklerkoch: matchAll single-regex block;
// rheinmetall: split-on-marker block + pagination).
import { pass, fail } from '../helpers.mjs';
import { resolveListUrl, parseListingPage, fetchHtmlListing, detectEntry } from '../../adapter-families/html-listing.mjs';

console.log('\nAdapter family — html_listing (generic engine)');

const hkConfig = {
  trustedHost: 'heckler-koch.com',
  defaultPath: '/de/Karriere/Stellenangebote',
  listPathMatch: 'Stellenangebote',
  block: {
    mode: 'matchAll',
    pattern: '<a\\b[^>]*href="(https://karriere\\.heckler-koch\\.com/jobposting/([a-z0-9]+))"[\\s\\S]*?</a>',
  },
  fields: { idUrlFromBlockMatch: true, urlIsRelative: false, title: '<h3\\b[^>]*>([\\s\\S]*?)</h3>' },
  errorPrefix: 'hecklerkoch',
};

try {
  if (resolveListUrl({ careers_url: 'https://www.heckler-koch.com/en/Career' }, hkConfig) === 'https://www.heckler-koch.com/de/Karriere/Stellenangebote') {
    pass('html_listing.resolveListUrl() defaults to the recipe default path');
  } else fail('html_listing.resolveListUrl() default wrong');

  if (resolveListUrl({ careers_url: 'https://evil.com/x.heckler-koch.com' }, hkConfig) === null) pass('html_listing.resolveListUrl() rejects spoofed host');
  else fail('html_listing.resolveListUrl() should reject spoofed host');

  const hkCard = (hash, title) =>
    `<a href="https://karriere.heckler-koch.com/jobposting/${hash}" target="_blank"><div><h3 class="text-lg">${title}</h3></div></a>`;
  const hkHtml = '<html>' + hkCard('d1be4446a0', 'Maschineneinrichter (m/w/d)') + hkCard('ba2bf2265b', 'Werkstudent') + '</html>';
  const hkRows = parseListingPage(hkHtml, 'https://x', hkConfig);
  if (hkRows.length === 2 && hkRows[0].url === 'https://karriere.heckler-koch.com/jobposting/d1be4446a0') {
    pass('html_listing (matchAll mode) reads id/url from the block match and title from within it');
  } else fail(`html_listing matchAll rows wrong: ${JSON.stringify(hkRows)}`);
} catch (e) {
  fail(`html_listing matchAll-mode tests crashed: ${e.message}`);
}

const rhmConfig = {
  trustedHost: 'rheinmetall.com',
  defaultPath: '/en/career/vacancies',
  listPathMatch: '/career/vacancies/?$',
  block: { mode: 'split', marker: '<div class="flex gap-0.5 group">' },
  fields: {
    idUrl: 'href="(/en/job/[^"]+/(\\d+))"',
    urlIsRelative: true,
    title: 'md:text-xl[^"]*">([\\s\\S]*?)</div>',
    location: 'class="flex flex-wrap mr-6">([\\s\\S]*?)</div>',
    locationSeparator: '|',
  },
  pagination: { param: 'page', start: 1, maxPages: 150, maxJobs: 1500, delayMs: 0 },
  errorPrefix: 'rheinmetall',
};

try {
  const card = (id, title, org) =>
    '<div class="flex gap-0.5 group">' +
    `<a href="/en/job/slug_${id}/${id}">img</a>` +
    `<div><a href="/en/job/slug_${id}/${id}"><div class="text-sm font-bold md:text-xl mb-2">${title}</div></a>` +
    `<div class="flex flex-wrap mr-6"> ${org} </div></div>` +
    `<a href="/en/job/slug_${id}/${id}">arrow</a></div>`;
  const pageHtml = '<html>' + card('111', 'Fertigungssteuerer', 'Rheinmetall Landsysteme GmbH | Kassel') + card('222', 'Softwareentwickler', 'Rheinmetall AG | Zürich') + '</html>';
  const rows = parseListingPage(pageHtml, 'https://www.rheinmetall.com', rhmConfig);
  if (rows.length === 2 && rows[0].location === 'Kassel' && rows[1].location === 'Zürich') {
    pass('html_listing (split mode) pairs each block\'s own fields (no cross-block bleed) and splits location on the separator');
  } else fail(`html_listing split-mode rows wrong: ${JSON.stringify(rows)}`);
  if (rows[0].url === 'https://www.rheinmetall.com/en/job/slug_111/111') pass('html_listing (split mode) resolves a relative url against origin');
  else fail(`html_listing relative-url resolution wrong: ${rows[0].url}`);

  const pages = [pageHtml, '<html>' + card('333', 'C', 'X GmbH | Kiel') + '</html>', '<html>' + card('333', 'C', 'X GmbH | Kiel') + '</html>'];
  let calls = 0;
  const seenUrls = [];
  const ctx = { sleep: async () => {}, fetchText: async (url) => { seenUrls.push(url); return pages[calls++] ?? pages[2]; } };
  const jobs = await fetchHtmlListing({ name: 'Rheinmetall', api: 'https://www.rheinmetall.com/en/career/vacancies' }, ctx, rhmConfig);
  if (jobs.length === 3 && calls === 3) pass('html_listing pagination stops on a clamped (no-fresh-ids) page');
  else fail(`html_listing pagination wrong: ${jobs.length} jobs after ${calls} calls`);
  if (seenUrls[0].endsWith('?page=1') && seenUrls[1].endsWith('?page=2')) pass('html_listing pagination builds ?param=N (1-based)');
  else fail(`html_listing pagination URLs wrong: ${JSON.stringify(seenUrls)}`);

  if (detectEntry({ careers_url: 'https://rheinmetall.com.evil.com/en/career/vacancies' }, rhmConfig) === null) pass('html_listing.detectEntry() rejects suffix-spoofed host');
  else fail('html_listing.detectEntry() should reject suffix-spoofed host');
} catch (e) {
  fail(`html_listing split-mode/pagination tests crashed: ${e.message}`);
}
