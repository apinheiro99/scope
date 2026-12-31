// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Rippling provider — hits the public per-tenant ATS board API.
// Auto-detects from a careers_url like `https://ats.rippling.com/<slug>/jobs`
// (the `<slug>` is the first path segment). Rippling's board API is public and
// zero-auth:
//   https://api.rippling.com/platform/api/ats/v1/board/<slug>/jobs
// Response shape: a JSON ARRAY of
//   { uuid, name, department: { id, label }, url, workLocation: { id, label } }
//
// Thin binding onto the json_api adapter family (ADR-0015 et seq.) — all
// behavior lives in adapter-families/json-api.mjs. Recipe-only migration:
// the adversarial review (2026-08-24) found this needed zero new engine
// capability — `arrayPath:""` (root-level JSON array) already existed. See
// providers/_rippling-recipe.mjs for the recipe config.

import { fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';
import { RIPPLING_RECIPE_CONFIG } from './_rippling-recipe.mjs';

/** @type {Provider} */
export default {
  id: 'rippling',

  detect(entry) {
    const url = entry.api || entry.careers_url || '';
    if (typeof url !== 'string') return null;
    try {
      return new RegExp(RIPPLING_RECIPE_CONFIG.urlPattern.regex).test(url) ? { url } : null;
    } catch {
      return null;
    }
  },

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, RIPPLING_RECIPE_CONFIG);
  },
};

/** Pure mapper — kept for any direct import of the old shape. */
export function parseRipplingResponse(json, companyName) {
  return mapJobs(json, { name: companyName, careers_url: 'https://ats.rippling.com/x' }, RIPPLING_RECIPE_CONFIG);
}
