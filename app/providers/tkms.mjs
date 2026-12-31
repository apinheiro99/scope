// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// TKMS (thyssenkrupp Marine Systems) provider — the careers app at
// jobs.tkmsgroup.com.
//
//   POST {origin}/api/filter/query
//   Content-Type: application/json
//   {"searchQuery":"","filter":{},"subclient":"tkms","locale":"en","page":0}
//   → {"jobs":[{"_geoloc":[…],"data":{id,title,city,country,state,company,
//        postingDate:"2026-07-02T22:00:00",locations:[{city,cityState,…}],…}}],
//      "page":0,"jobsPerPage":20,"nextPage":1,"totalHits":330}
//
// `page` is 0-based; `nextPage` is null on the last page. The public job page is
// {origin}/{locale}/job/{slug}/{id} — the slug is cosmetic (a stub resolves the
// same posting, verified).
//
// Thin binding onto the json_api adapter family (ADR-0015/ADR-0018/ADR-0019)
// — all behavior lives in adapter-families/json-api.mjs. First consumer of
// the keywordPaged POST-pagination completion kit (config.pagination.
// startPage/stopOnFalsyPath): tkms POSTs a 0-based `page` and signals the
// last page via `nextPage: null` rather than a short page or a known total.
// See providers/_tkms-recipe.mjs for the recipe config and its documented
// parity gaps vs the legacy hand-written parser.

import { fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';
import { TKMS_RECIPE_CONFIG } from './_tkms-recipe.mjs';

/** @type {Provider} */
export default {
  id: 'tkms',

  detect(entry) {
    const url = entry.api || entry.careers_url || '';
    if (typeof url !== 'string') return null;
    try {
      return new RegExp(TKMS_RECIPE_CONFIG.urlPattern.regex).test(url) ? { url } : null;
    } catch {
      return null;
    }
  },

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, TKMS_RECIPE_CONFIG);
  },
};

/** Pure mapper — kept for any direct import of the old shape. */
export function normalizeTkmsJob(job, entryName) {
  const rows = mapJobs({ jobs: [job] }, { name: entryName, careers_url: 'https://jobs.tkmsgroup.com/en' }, TKMS_RECIPE_CONFIG);
  return rows[0] || null;
}
