// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Breezy HR provider — now a thin recipe binding over the json_api adapter
// family (adapter-families/json-api.mjs, ADR-0015). Per-tenant subdomains
// are the variable part, so the recipe uses hostPattern (a regex) instead of
// a static allowedHosts list — mirrors the old BREEZY_HOST_RE. An explicit
// api: URL is normalized through the same urlPattern as careers_url
// (applyUrlPatternToApi) — breezy.mjs always derived `https://<tenant>.breezy.hr/json`
// from whichever field supplied the tenant host, never treated api: as the
// literal final endpoint. Location prefers the ready-made location.name, else
// assembles city/state/country.name — locationFallbackParts — then
// conditionally appends "Remote" unless already present — remoteAppend.
// All behavior lives in the generic engine; this file only carries the
// breezy-specific recipe data plus the Provider `id`/`detect` shape
// scan.mjs's registry requires.

import { resolveApiUrl, fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';

const RECIPE = {
  hostPattern: '^[a-z0-9][a-z0-9-]*\\.breezy\\.hr$',
  urlPattern: {
    regex: '^https://([a-z0-9][a-z0-9-]*\\.breezy\\.hr)',
    template: 'https://{1}/json',
  },
  applyUrlPatternToApi: true,
  arrayPath: '',
  urlHttpsOnly: true,
  locationFallbackParts: [{ path: 'location.city' }, { path: 'location.state' }, { path: 'location.country.name' }],
  remoteAppend: { flagPath: 'location.is_remote', literal: 'Remote', skipIfRegex: 'remote' },
  fields: { title: 'name', url: 'url', location: 'location.name', postedAt: 'published_date' },
};

/** @type {Provider} */
export default {
  id: 'breezy',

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
 * Parse a Breezy `<tenant>.breezy.hr/json` response — thin wrapper over the
 * generic engine for callers/tests that reference this provider's parse
 * function by name (kept for backward-compat with tests/providers/breezy.test.mjs).
 * No logic lives here — see adapter-families/json-api.mjs's fetchJsonApi().
 * @param {any} json
 * @param {string} companyName
 * @returns {Array<{title: string, url: string, company: string, location: string, postedAt?: number}>}
 */
export function parseBreezyResponse(json, companyName) {
  return mapJobs(json, { name: companyName }, RECIPE);
}
