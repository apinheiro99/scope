// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Remotive provider — board-wide aggregator feed
// (https://remotive.com/api/remote-jobs). Returns { jobs: [...] }. The full
// feed (no ?search=) is fetched so scan.mjs's title_filter can gate on the
// configured AI/ML titles; the feed's own ?search= is too narrow (a substring
// match that misses e.g. "ML Engineer"). Thin binding onto the json_api
// adapter family (ADR-0015) — all behavior lives in
// adapter-families/json-api.mjs.
//
// Wire in via a `job_boards:` entry with `provider: remotive`.

import { fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';

const FEED_URL = 'https://remotive.com/api/remote-jobs';

export const REMOTIVE_RECIPE = {
  fixedUrl: FEED_URL,
  urlRequireAbsolute: true, // any http(s) host, no allowlist (matches legacy — remotive's own domain isn't enforced)
  allowedHosts: ['remotive.com'],
  arrayPath: 'jobs',
  titleRequired: true,
  requireArrayShape: true,
  errorPrefix: 'remotive',
  fields: { title: 'title', url: 'url', location: 'candidate_required_location', company: 'company_name' },
  companyDefault: 'Remotive',
};

/** @type {Provider} */
export default {
  id: 'remotive',

  /**
   * @param {{ name?: string }} entry - The job_boards entry being processed.
   * @param {{ fetchJson: (url: string, opts?: { redirect?: 'error'|'follow'|'manual' }) => Promise<any> }} ctx - HTTP context.
   */
  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, REMOTIVE_RECIPE);
  },
};

/** Pure mapper — kept for any direct import of the old shape (none currently in repo). */
export function parseRemotiveResponse(json, entry = {}) {
  return mapJobs(json, entry, REMOTIVE_RECIPE);
}
