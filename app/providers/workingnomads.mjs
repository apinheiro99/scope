// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Working Nomads provider — board-wide aggregator feed
// (https://www.workingnomads.com/api/exposed_jobs/). Returns a JSON array of
// postings; scan.mjs applies the configured title_filter/location_filter.
// Thin binding onto the json_api adapter family (ADR-0015) — all behavior
// lives in adapter-families/json-api.mjs.
//
// Wire in via a `job_boards:` entry with `provider: workingnomads`.

import { fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';

const FEED_URL = 'https://www.workingnomads.com/api/exposed_jobs/';

export const WORKINGNOMADS_RECIPE = {
  fixedUrl: FEED_URL,
  allowedHosts: ['www.workingnomads.com'],
  urlRequireAbsolute: true,
  titleRequired: true,
  requireArrayShape: true,
  errorPrefix: 'workingnomads',
  fields: { title: 'title', url: 'url', location: 'location', company: 'company_name' },
  companyDefault: 'Working Nomads',
};

/** @type {Provider} */
export default {
  id: 'workingnomads',

  /**
   * @param {{ name?: string }} entry - The job_boards entry being processed.
   * @param {{ fetchJson: (url: string, opts?: { redirect?: 'error'|'follow'|'manual' }) => Promise<any> }} ctx - HTTP context.
   */
  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, WORKINGNOMADS_RECIPE);
  },
};

/** Pure mapper — kept for any direct import of the old shape (none currently in repo). */
export function parseWorkingNomadsResponse(json, entry = {}) {
  return mapJobs(json, entry, WORKINGNOMADS_RECIPE);
}
