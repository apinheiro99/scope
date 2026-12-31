// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Pinpoint provider — hits the public per-tenant postings.json feed.
// Thin recipe binding over adapter-families/json-api.mjs's `json_api` engine —
// pure config-only recipe, no new capability needed (hostPattern,
// urlFallbackChain/urlHttpsOnly, locationFallbackParts already existed).
// Behavior lives in the engine; this file only carries id/detect() + the
// pinpoint-pilot recipe's shape for tests/typechecking. See ADR-0015/ADR-0016
// in Atlas and adapter_recipes.config_json (recipe id "pinpoint-pilot") in
// PostgreSQL for the authoritative recipe.
//
// Per-tenant subdomains are the variable part — SSRF defence uses a regex
// match on `<safe-slug>.pinpointhq.com` rather than a static allowlist, the
// same approach as the recruitee provider.

import { resolveApiUrl, fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';

// The tenant label must be a valid DNS label: it may contain hyphens but must
// not start or end with one (so `acme-.pinpointhq.com` is rejected). The
// optional trailing group keeps single-character labels (e.g. `a.pinpointhq.com`)
// valid.
const PINPOINT_HOST_RE = '^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.pinpointhq\\.com$';

export const PINPOINT_RECIPE = {
  hostPattern: PINPOINT_HOST_RE,
  urlPattern: {
    regex: '^https://([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.pinpointhq\\.com)',
    template: 'https://{1}/postings.json',
  },
  arrayPath: 'data',
  requireUrl: true,
  titleRequired: true,
  urlFallbackChain: ['url'],
  urlHttpsOnly: true,
  // location: prefer location.name, else assemble from city/province — mirrors
  // the original parsePinpointResponse's `name || [city, province].join(', ')`.
  locationFallbackParts: [{ path: 'location.city' }, { path: 'location.province' }],
  fields: { title: 'title', location: 'location.name' },
  errorPrefix: 'pinpoint',
};

/** @type {Provider} */
export default {
  id: 'pinpoint',

  detect(entry) {
    const apiUrl = resolveApiUrl(entry, PINPOINT_RECIPE);
    return apiUrl ? { url: apiUrl } : null;
  },

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, PINPOINT_RECIPE);
  },
};

/**
 * Parse a Pinpoint /postings.json response into normalized jobs. Kept exported
 * under its original name for the existing test suite / any external callers —
 * now a thin wrapper over the engine's mapJobs().
 * @param {any} json
 * @param {string} companyName
 */
export function parsePinpointResponse(json, companyName) {
  return mapJobs(json, { name: companyName }, PINPOINT_RECIPE);
}
