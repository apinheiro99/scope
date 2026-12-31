// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Flowxtra provider — thin recipe binding over the json_api adapter family
// (adapter-families/json-api.mjs, ADR-0015/0017). Board-wide aggregator
// across every company hosted on Flowxtra: https://app.flowxtra.com/api/central/jobs
// Response shape: { success, data: { data: [ { title, urlJobApplay,
//   name_company, city_company, state_company, country_company, workplace,
//   date_share, ... } ], next_page_url, last_page, per_page, total, ... },
//   message }
//
// Public, no-auth, cross-tenant — one call lists live postings from every
// company using Flowxtra as its ATS, so this is a board-wide aggregator like
// arbeitnow/echojobs/thehub, not a per-company provider: scan.mjs's own
// title/location filters narrow the result afterwards.
//
// Wire in via a `job_boards:` entry with `provider: flowxtra`.

import { fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';

const JOBS_ENDPOINT = 'https://app.flowxtra.com/api/central/jobs';

export const FLOWXTRA_RECIPE = {
  fixedUrl: JOBS_ENDPOINT,
  allowedHosts: ['app.flowxtra.com'],
  arrayPath: 'data.data',
  requireArrayShape: true,
  errorPrefix: 'flowxtra',
  titleRequired: true,
  // url must be an absolute https apply link on flowxtra.com — display-only
  // dedup key, never server-fetched, so this is a trust check not an SSRF guard.
  urlAllowedHosts: ['flowxtra.com'],
  fields: { title: 'title', url: 'urlJobApplay', company: 'name_company', location: 'location', postedAt: 'date_share' },
  companyDefault: 'Flowxtra',
  // No explicit `location` field on the wire — city/state/country parts are
  // always assembled, then workplace==="Remote" always appends "Remote"
  // (never skipped even if a part already mentions it, matching the legacy
  // scraper's unconditional filter+join).
  locationFallbackParts: [{ path: 'city_company' }, { path: 'state_company' }, { path: 'country_company' }],
  locationValueMarker: {
    fieldPath: 'workplace',
    cases: [{ equals: 'remote', mode: 'append', literal: 'Remote', separator: ', ' }],
  },
  pagination: {
    pageParam: 'page',
    perPageParam: 'per_page',
    perPage: 100,
    extraParams: { status: 'Live' },
    extraParamsPosition: 'before', // ?status=Live&per_page=100&page=N, matches legacy order
    maxPagesDefault: 3,
    maxPagesCap: 50,
    maxPagesField: 'max_pages',
    // stop on a short page OR a falsy next_page_url — matches legacy's
    // `!json.data.next_page_url || rows.length < PER_PAGE`.
    stopOnFalsyPath: 'data.next_page_url',
  },
};

/** @type {Provider} */
export default {
  /**
   * @param {{ name?: string, max_pages?: number }} entry
   * @param {{ fetchJson: (url: string, opts?: any) => Promise<any> }} ctx
   */
  id: 'flowxtra',

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, FLOWXTRA_RECIPE);
  },
};

/** Pure mapper — kept for any direct import of the old shape. */
export function normalizeFlowxtraJob(j, fallbackCompany) {
  return mapJobs({ data: { data: [j] } }, { name: fallbackCompany }, FLOWXTRA_RECIPE)[0] ?? null;
}
