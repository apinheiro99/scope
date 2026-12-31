// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Arbeitnow provider — thin recipe binding over the json_api adapter family
// (adapter-families/json-api.mjs, ADR-0015). Board-wide aggregator feed
// (EU/DACH-heavy, but international): https://www.arbeitnow.com/api/job-board-api
// Response shape: { data: [ { slug, company_name, title, description, remote,
//   url, tags, job_types, location, created_at } ], links, meta }
//
// Jobs are ordered newest-first, 100 per page. The API echoes a rotating
// featured `?search=` term into links.next, so page URLs are built directly as
// `?page=N` via the family's generic pagination capability (never by
// following links.next) to keep the FULL board in view — scan.mjs's
// title_filter then gates on the configured titles.
//
// Wire in via a `job_boards:` entry with `provider: arbeitnow`.

import { fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';

const FEED_BASE = 'https://www.arbeitnow.com/api/job-board-api';

export const ARBEITNOW_RECIPE = {
  fixedUrl: FEED_BASE,
  allowedHosts: ['www.arbeitnow.com'],
  arrayPath: 'data',
  requireArrayShape: true,
  errorPrefix: 'arbeitnow',
  titleRequired: true,
  // url must be an absolute https posting link on www.arbeitnow.com — Arbeitnow
  // always serves postings there, so an off-host URL is untrusted and dropped.
  urlAllowedHosts: ['www.arbeitnow.com'],
  fields: { title: 'title', url: 'url', company: 'company_name', location: 'location', postedAt: 'created_at' },
  companyDefault: 'Arbeitnow',
  // remote:true appends "Remote" to the location (never collapsed away).
  remoteAppend: { flagPath: 'remote', literal: 'Remote' },
  // created_at is epoch SECONDS on the wire; json_api's postedAt mapping only
  // accepts a raw number as-is (postedAtNumericOnly semantics apply to any
  // numeric field), so seconds→ms conversion needs a dedicated flag.
  postedAtSecondsToMs: true,
  pagination: {
    pageParam: 'page',
    perPage: 100, // short-page threshold; no per_page query param is sent (matches legacy)
    maxPagesDefault: 3,
    maxPagesCap: 50,
    maxPagesField: 'max_pages',
  },
};

/** @type {Provider} */
export default {
  /**
   * @param {{ name?: string, max_pages?: number }} entry
   * @param {{ fetchJson: (url: string, opts?: any) => Promise<any> }} ctx
   */
  id: 'arbeitnow',

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, ARBEITNOW_RECIPE);
  },
};

/** Pure mapper — kept for any direct import of the old shape. */
export function parseArbeitnowResponse(json, entry = {}) {
  return mapJobs(json, entry, ARBEITNOW_RECIPE);
}

/** Kept for tests that import the old per-job normalizer name directly. */
export function normalizeArbeitnowJob(j, fallbackCompany) {
  return mapJobs({ data: [j] }, { name: fallbackCompany }, ARBEITNOW_RECIPE)[0] ?? null;
}
