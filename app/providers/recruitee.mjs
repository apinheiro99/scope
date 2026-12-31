// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Recruitee provider — now a thin recipe binding over the json_api adapter
// family (adapter-families/json-api.mjs, ADR-0015). Per-tenant subdomains
// are the variable part, so the recipe uses hostPattern (a regex) instead of
// a static allowedHosts list — mirrors the old RECRUITEE_HOST_RE. The
// per-offer URL prefers careers_url over url and is https-only but NOT
// host-locked (Recruitee tenants commonly serve postings on their own
// custom domain, e.g. careers.hostaway.com) — urlFallbackChain +
// urlHttpsOnly reproduce that. Location prefers the explicit `location`
// field, else assembles city/country/remote — locationFallbackParts.
// All behavior lives in the generic engine; this file only carries the
// recruitee-specific recipe data plus the Provider `id`/`detect` shape
// scan.mjs's registry requires.

import { resolveApiUrl, fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';

const RECIPE = {
  hostPattern: '^[a-z0-9][a-z0-9-]*\\.recruitee\\.com$',
  urlPattern: {
    regex: '^https://([a-z0-9][a-z0-9-]*\\.recruitee\\.com)',
    template: 'https://{1}/api/offers/',
  },
  arrayPath: 'offers',
  requireUrl: false,
  urlFallbackChain: ['careers_url', 'url'],
  urlHttpsOnly: true,
  locationFallbackParts: [{ path: 'city' }, { path: 'country' }, { path: 'remote', literal: 'Remote' }],
  fields: { title: 'title', url: 'careers_url', location: 'location' },
};

/** @type {Provider} */
export default {
  id: 'recruitee',

  detect(entry) {
    try {
      const apiUrl = resolveApiUrl(entry, RECIPE);
      return apiUrl ? { url: apiUrl } : null;
    } catch {
      return null;
    }
  },

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, RECIPE);
  },
};

/**
 * Parse a Recruitee /api/offers/ response — thin wrapper over the generic
 * engine for callers/tests that reference this provider's parse function by
 * name (kept for backward-compat with tests/providers/recruitee.test.mjs).
 * No logic lives here — see adapter-families/json-api.mjs's fetchJsonApi().
 * @param {any} json
 * @param {string} companyName
 * @returns {Array<{title: string, url: string, company: string, location: string}>}
 */
export function parseRecruiteeResponse(json, companyName) {
  return mapJobs(json, { name: companyName }, RECIPE);
}
