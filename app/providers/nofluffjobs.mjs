// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// NoFluffJobs provider — the public search API at nofluffjobs.com.
//
//   POST https://nofluffjobs.com/api/search/posting?pageTo=1&sort=newest&...
//   Content-Type: application/infiniteSearch+json
//   { "criteriaSearch": {...empty filter arrays...}, "pageSize": 20, "withSalaryMatch": true }
//   → { "postings": [{title, name, url|id, posted, location:{places:[...],fullyRemote}, ...}],
//       "totalPages": N }
//
// `pageTo` is 1-based and rides the URL's query string on a POST request;
// `totalPages` is a PAGE count (not an item count) — the last page is
// reached when pageTo >= totalPages.
//
// Thin binding onto the json_api adapter family (ADR-0015/ADR-0018/ADR-0019/
// ADR-0020) — all behavior lives in adapter-families/json-api.mjs. First
// consumer of the POST+URL-query-param hybrid pagination
// (config.pagination.pageQueryParam) and the totalPagesPath page-count stop
// (config.pagination.totalPagesPath). See providers/_nofluffjobs-recipe.mjs
// for the recipe config and its documented parity gaps vs the legacy
// hand-written parser.

import { fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';
import { NOFLUFFJOBS_RECIPE_CONFIG } from './_nofluffjobs-recipe.mjs';

/** @type {Provider} */
export default {
  id: 'nofluffjobs',

  detect(entry) {
    const url = entry.api || entry.careers_url || '';
    if (typeof url !== 'string') return null;
    try {
      return new RegExp(NOFLUFFJOBS_RECIPE_CONFIG.urlPattern.regex).test(url) ? { url } : null;
    } catch {
      return null;
    }
  },

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, NOFLUFFJOBS_RECIPE_CONFIG);
  },
};

/** Pure mapper — kept for any direct import of the old shape. */
export function normalizeNoFluffJobsJob(posting, entryName) {
  const rows = mapJobs({ postings: [posting] }, { name: entryName, careers_url: 'https://nofluffjobs.com' }, NOFLUFFJOBS_RECIPE_CONFIG);
  return rows[0] || null;
}
