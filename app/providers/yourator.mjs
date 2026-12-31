// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Yourator provider — board-wide aggregator feed (yourator.co, Taiwan startup
// board): https://www.yourator.co/api/v4/jobs?page=N. Response shape:
//   { payload: { hasMore, jobs: [ { name, path, location, company: { brand },
//       thirdPartyUrl, ... } ] } }
//
// Thin binding onto the json_api adapter family (ADR-0015) — all behavior
// lives in adapter-families/json-api.mjs. Two family capabilities added for
// this cutover: `ctx.maxPages` now caps the shortPage pagination strategy
// (verify-portals.mjs's liveness probe), and urlFallbackChain entries can
// carry per-candidate `stripQueryParamPrefix` / `rootRelativeOrigin` options
// — here, the employer's own ATS URL (any https origin, utm_* ad params
// stripped) preferred over the board's own root-relative posting path
// (pinned to www.yourator.co).

import { fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';

const FEED_URL = 'https://www.yourator.co/api/v4/jobs';

export const YOURATOR_RECIPE = {
  fixedUrl: FEED_URL,
  allowedHosts: ['www.yourator.co'],
  arrayPath: 'payload.jobs',
  requireArrayShape: true,
  errorPrefix: 'yourator',
  titleRequired: true,
  fields: {
    title: 'name',
    location: 'location',
    company: 'company.brand',
  },
  companyDefault: 'Yourator',
  urlFallbackChain: [
    { path: 'thirdPartyUrl', httpsOnly: true, stripQueryParamPrefix: 'utm_' },
    { path: 'path', rootRelativeOrigin: 'https://www.yourator.co', hostPattern: '^www\\.yourator\\.co$' },
  ],
  pagination: {
    pageParam: 'page',
    maxPagesField: 'max_pages',
    maxPagesDefault: 120,
    maxPagesCap: 500,
    stopOnFalsyPath: 'payload.hasMore',
    interPageDelayMs: 200,
  },
};

/** @type {Provider} */
export default {
  id: 'yourator',

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, YOURATOR_RECIPE);
  },
};

/** Pure mapper — kept for any direct import of the old shape. */
export function normalizeYouratorJob(j, fallbackCompany) {
  const rows = mapJobs({ payload: { jobs: [j] } }, { name: fallbackCompany }, YOURATOR_RECIPE);
  return rows[0] || null;
}
