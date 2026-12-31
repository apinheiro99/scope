// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Jobicy provider — board-wide remote-jobs aggregator feed
// (https://jobicy.com/api/v2/remote-jobs?count=50). Returns { jobs: [...] }.
// Thin binding onto the json_api adapter family (ADR-0015) — all behavior
// lives in adapter-families/json-api.mjs; this recipe is also seeded into
// adapter_recipes for the canonical PostgreSQL path.
//
// Wire in via a `job_boards:` entry with `provider: jobicy`.

import { fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';

const FEED_URL = 'https://jobicy.com/api/v2/remote-jobs?count=50';

export const JOBICY_RECIPE = {
  fixedUrl: FEED_URL,
  allowedHosts: ['jobicy.com'],
  arrayPath: 'jobs',
  titleRequired: true,
  urlAllowedHosts: ['jobicy.com', 'www.jobicy.com'],
  fields: {
    title: 'jobTitle',
    url: 'url',
    location: 'jobGeo',
    postedAt: 'pubDate',
    company: 'companyName',
  },
  companyDefault: 'Jobicy',
};

/** @type {Provider} */
export default {
  id: 'jobicy',

  detect(entry) {
    return entry?.provider === 'jobicy' ? { url: FEED_URL } : null;
  },

  /**
   * @param {{ name?: string }} entry - The job_boards entry being processed.
   * @param {{ fetchJson: (url: string, opts?: { redirect?: 'error'|'follow'|'manual' }) => Promise<any> }} ctx - HTTP context.
   */
  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, JOBICY_RECIPE);
  },
};

/**
 * Pure, synchronous mapper — kept for tests/providers/jobicy.test.mjs, which
 * exercises this signature directly. Delegates entirely to the json_api
 * engine's mapJobs(); no parsing logic lives here anymore.
 * @param {any} json
 * @param {string} [defaultCompany]
 */
export function parseJobicyResponse(json, defaultCompany = 'Jobicy') {
  if (!json || !Array.isArray(json.jobs)) return [];
  return mapJobs(json, { name: defaultCompany }, JOBICY_RECIPE);
}
