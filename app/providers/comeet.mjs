// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Comeet (Spark Hire Recruit) provider — now a thin recipe binding over the
// json_api adapter family (adapter-families/json-api.mjs, ADR-0015/0016).
// Neither a company-uid nor its per-tenant token is derivable from a branded
// careers URL, so the full API URL (including ?token=) must be supplied
// verbatim via `api:` or `careers_url` — directUrlFields, checked in that
// order. The SSRF defence pins both hostname (www.comeet.co) AND the
// /careers-api/ path prefix (requiredPathPrefix) rather than a per-tenant
// subdomain regex — a single fixed host serves many unrelated paths.
// redactQueryParams strips ?token= from any thrown error or logged detect()
// url, matching the original's redactToken(). All behavior lives in the
// generic engine; this file only carries the comeet-specific recipe data
// plus the Provider `id`/`detect` shape scan.mjs's registry requires.

import { resolveApiUrl, fetchJsonApi, mapJobs, redactUrl } from '../adapter-families/json-api.mjs';

const RECIPE = {
  allowedHosts: ['www.comeet.co'],
  requiredPathPrefix: '/careers-api/',
  redactQueryParams: ['token'],
  directUrlFields: ['api', 'careers_url'],
  missingUrlMessage: 'cannot derive API URL for {name} (set api: to the full careers-api positions URL)',
  arrayPath: '',
  requireUrl: true,
  titleRequired: true,
  urlFallbackChain: ['url_active_page', 'url_comeet_hosted_page'],
  urlHttpsOnly: true,
  remoteAppend: { flagPath: 'location.is_remote', literal: 'Remote', skipIfRegex: 'remote' },
  fields: { title: 'name', url: 'url_active_page', location: 'location.name', postedAt: 'time_updated' },
};

/** @type {Provider} */
export default {
  id: 'comeet',

  detect(entry) {
    const apiUrl = resolveApiUrl(entry, RECIPE);
    // The DetectHit url is informational (the framework may log it), so strip
    // the secret ?token= before returning it — fetch() re-resolves the real
    // URL from the entry, so redaction here is safe.
    return apiUrl ? { url: redactUrl(apiUrl, RECIPE.redactQueryParams) } : null;
  },

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, RECIPE);
  },
};

/**
 * Parse a Comeet careers-api positions response — thin wrapper over the
 * generic engine for callers/tests that reference this provider's parse
 * function by name (kept for backward-compat with tests/providers/comeet.test.mjs).
 * No logic lives here — see adapter-families/json-api.mjs's fetchJsonApi().
 * @param {any} json
 * @param {string} companyName
 * @returns {Array<{title: string, url: string, company: string, location: string, postedAt?: number}>}
 */
export function parseComeetResponse(json, companyName) {
  return mapJobs(json, { name: companyName }, RECIPE);
}
