// tests/providers/beesite.test.mjs — rewritten for the json_api thin-binding
// shape (2026-08-25, amazon/oraclecloud/beesite session). Ported every
// assertion from the pre-migration hand-written-parser version, adapted to
// fetch()/parseBeesiteResponse instead of the retired resolveConfig/
// buildSearchUrl/parseBeesiteDate/parseSearchResult.
import { pass, fail, ROOT } from '../helpers.mjs';
import { join } from 'path';
import { pathToFileURL } from 'url';

console.log('\nProvider — beesite (milch & zucker GJB search API, json_api recipe)');
try {
  const beesiteModule = await import(pathToFileURL(join(ROOT, 'providers/beesite.mjs')).href);
  const beesite = beesiteModule.default;
  const { parseBeesiteResponse } = beesiteModule;

  if (beesite.id === 'beesite') pass('beesite.id is "beesite"');
  else fail(`beesite.id is ${JSON.stringify(beesite.id)}`);

  if (beesite.detect({ careers_url: 'https://mercedes-benz.app.beesite.de' })) pass('beesite.detect() claims a *.app.beesite.de host');
  else fail('beesite.detect() should claim a beesite.de host');
  if (beesite.detect({ careers_url: 'https://evil.com/x.beesite.de' }) === null && beesite.detect({ careers_url: 'https://beesite.de.evil.com/x' }) === null) {
    pass('beesite.detect() rejects path- and suffix-spoofed hosts');
  } else {
    fail('beesite.detect() should reject spoofed hosts');
  }

  // parseBeesiteResponse — id/title/absolute-URL required, cities joined,
  // entities decoded, ISO date parsed.
  const mkItem = (id, title, uri) => ({
    MatchedObjectId: String(id),
    MatchedObjectDescriptor: { PositionID: `x${id}`, PositionTitle: title, PositionURI: uri, PositionLocation: [{ CityName: 'Bremen' }, { CityName: 'Berlin' }], PublicationStartDate: '2026-07-04' },
  });
  const beeJson = {
    SearchResult: {
      SearchResultCount: 2,
      SearchResultCountAll: 42,
      SearchResultItems: [
        mkItem(1, 'R&amp;D Architect', 'https://jobs.example.com/a-1'),
        { MatchedObjectId: '2', MatchedObjectDescriptor: { PositionTitle: 'No URI — dropped', PositionURI: '/relative' } },
      ],
    },
  };
  const rows = parseBeesiteResponse(beeJson, 'Mercedes-Benz');
  if (rows.length === 1) pass('parseBeesiteResponse maps items, drops non-absolute URIs');
  else fail(`parseBeesiteResponse returned ${rows.length} rows, expected 1`);
  if (rows[0]?.title === 'R&D Architect') pass('parseBeesiteResponse decodes HTML entities in the title');
  else fail(`title wrong: ${JSON.stringify(rows[0]?.title)}`);
  if (rows[0]?.location === 'Bremen / Berlin') pass('parseBeesiteResponse joins city names with " / "');
  else fail(`location wrong: ${JSON.stringify(rows[0]?.location)}`);
  if (rows[0]?.postedAt === Date.UTC(2026, 6, 4)) pass('parseBeesiteResponse parses the ISO PublicationStartDate as UTC midnight');
  else fail(`postedAt wrong: ${JSON.stringify(rows[0]?.postedAt)}`);
  if (rows[0]?.url === 'https://jobs.example.com/a-1') pass('parseBeesiteResponse keeps the branded PositionURI verbatim');
  else fail(`url wrong: ${JSON.stringify(rows[0]?.url)}`);
  if (rows[0]?.company === 'Mercedes-Benz') pass('parseBeesiteResponse falls back to entry.name for company');
  else fail(`company wrong: ${JSON.stringify(rows[0]?.company)}`);

  // fetch — paginates by FirstItem (1-based, offsetBase) until a short page,
  // and the search payload is JSON in one `?data=` query param.
  const beePage = (ids) => ({ SearchResult: { SearchResultCount: ids.length, SearchResultCountAll: 150, SearchResultItems: ids.map((i) => mkItem(i, `Job ${i}`, `https://jobs.example.com/j-${i}`)) } });
  const beePages = [beePage(Array.from({ length: 100 }, (_, i) => i + 1)), beePage([100, 101, 102])];
  let beeCalls = 0;
  const beeSeen = [];
  const beeCtx = {
    transport: 'http',
    async fetchJson(url) { beeSeen.push(decodeURIComponent(url)); beeCalls++; return beePages[beeCalls - 1] ?? beePage([]); },
    async fetchText() { return ''; },
  };
  const beeJobs = await beesite.fetch(
    { name: 'MB', api: 'https://x.app.beesite.de', beesite: { languageCode: 'DE', searchCriteria: [{ CriterionName: 'PositionLocation.Country', CriterionValue: [329] }] } },
    beeCtx,
  );
  if (beeSeen[0]?.includes('"FirstItem":1') && beeSeen[0]?.includes('"LanguageCode":"DE"') && beeSeen[0]?.includes('"CriterionValue":[329]')) {
    pass('beesite.fetch() page 1 requests FirstItem:1 (offsetBase) and passes the per-entry language/criteria through entryPath');
  } else {
    fail(`page 1 payload wrong: ${beeSeen[0]?.slice(0, 160)}`);
  }
  if (beeSeen[1]?.includes('"FirstItem":101')) pass('beesite.fetch() page 2 requests FirstItem:101');
  else fail(`page 2 payload wrong: ${beeSeen[1]?.slice(0, 160)}`);
  if (beeCalls === 2 && beeJobs.length === 102) pass('beesite.fetch() paginates via jsonQueryParam and dedups across pages (100+3 with 1 overlap)');
  else fail(`beesite.fetch() returned ${beeJobs.length} jobs after ${beeCalls} calls (expected 2 / 102)`);

  // default languageCode/searchCriteria when the entry sets no beesite: block
  const beeCtx2 = { transport: 'http', async fetchJson(url) { beeSeen.push(decodeURIComponent(url)); return beePage([]); }, async fetchText() { return ''; } };
  await beesite.fetch({ name: 'NoConfig', api: 'https://y.app.beesite.de' }, beeCtx2);
  const lastCall = beeSeen[beeSeen.length - 1];
  if (lastCall.includes('"LanguageCode":"EN"') && lastCall.includes('"SearchCriteria":[]')) {
    pass('beesite.fetch() defaults to LanguageCode:"EN" and an empty SearchCriteria when the entry sets neither');
  } else {
    fail(`defaults wrong: ${lastCall?.slice(0, 160)}`);
  }
} catch (e) {
  fail(`beesite provider tests crashed: ${e.message}`);
}
