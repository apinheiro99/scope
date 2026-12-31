// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Phenom People provider — the "CareerConnect" career sites many large
// enterprises run (branded domains like careers.exampleco.com). The search
// SPA talks to a public, no-auth JSON widget endpoint on the BRANDED host:
//   POST {origin}/widgets
// See providers/_phenom-recipe.mjs for the full request/response shape and
// documented parity gaps.
//
// No auto-detection: every known phenompeople.com tenant host permanently
// redirects to its own branded domain, which redirect:'error' can't follow —
// a tenant is always wired via explicit `provider: phenom` + careers_url
// pointed at its branded origin (the /widgets endpoint lives on that same
// origin, so no separate `api:` is needed).
//
// A portals entry configures the tenant via a `phenom:` block:
//   phenom:
//     lang: en_global               # widget locale (default en_global)
//     country: global                # widget country scope (default global)
//     selectedFields: { country: ["Germany"] }   # optional facet filter
//
// Thin binding onto the json_api adapter family (ADR-0015 et seq.) — all
// behavior lives in adapter-families/json-api.mjs.

import { fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';
import { PHENOM_RECIPE_CONFIG } from './_phenom-recipe.mjs';

/** @type {Provider} */
export default {
  id: 'phenom',

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, PHENOM_RECIPE_CONFIG);
  },
};

/** Pure mapper — kept for any direct import of the old shape. */
export function parseRefineSearchResponse(json, entry) {
  return mapJobs(json, entry, PHENOM_RECIPE_CONFIG);
}
