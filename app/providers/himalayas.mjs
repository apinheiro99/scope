// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Himalayas provider — now a thin recipe binding over the json_api adapter
// family (adapter-families/json-api.mjs, ADR-0015/0016). Board-wide fixed
// feed (fixedUrl), each job's url resolved from an applicationLink->guid
// fallback chain re-validated per-candidate against the himalayas.app host
// (urlHostPattern — generalizes cleanHimalayasUrl()'s independent
// re-validation of both fields). All behavior lives in the generic engine;
// this file only carries the himalayas-specific recipe data plus the
// Provider `id`/`detect` shape scan.mjs's registry requires.

import { resolveApiUrl, fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';

const RECIPE = {
  fixedUrl: 'https://himalayas.app/jobs/api?limit=50',
  allowedHosts: ['himalayas.app'],
  arrayPath: 'jobs',
  requireArrayShape: true,
  errorPrefix: 'himalayas',
  urlFallbackChain: ['applicationLink', 'guid'],
  urlHttpsOnly: true,
  urlHostPattern: '^(?:[a-z0-9-]+\\.)?himalayas\\.app$',
  titleRequired: true,
  postedAtAutoScale: true,
  fields: { title: 'title', url: 'applicationLink', company: 'companyName', location: 'locationRestrictions', postedAt: 'pubDate' },
};

/** @type {Provider} */
export default {
  id: 'himalayas',

  detect(entry) {
    if (entry?.provider !== 'himalayas') return null;
    const apiUrl = resolveApiUrl(entry, RECIPE);
    return apiUrl ? { url: apiUrl } : null;
  },

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, RECIPE);
  },
};

/**
 * Parse a Himalayas jobs API response — thin wrapper over the generic engine
 * for callers/tests that reference this provider's parse function by name
 * (kept for backward-compat with tests/providers/himalayas.test.mjs). No
 * logic lives here — see adapter-families/json-api.mjs's fetchJsonApi().
 * @param {unknown} json
 * @returns {Array<{title: string, url: string, company: string, location: string, postedAt?: number}>}
 */
export function parseHimalayasResponse(json) {
  return mapJobs(json, {}, RECIPE);
}
