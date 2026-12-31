// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Glints provider — hits the public GraphQL v2-alc endpoint.
//
// Glints (glints.com) covers Singapore, Indonesia, Malaysia, and Vietnam.
// Their internal API is a no-auth GraphQL endpoint at /api/v2-alc/graphql that
// powers the job search page. The schema is reverse-engineered and may change.
//
// This provider is designed for explicit `provider: glints` in portals.yml.
// Auto-detection is not supported — Glints is a job board aggregator, not
// a company ATS.
//
// Portal entry fields (all optional):
//   api             — GraphQL endpoint URL override (default endpoint below)
//   searchKeywords  — Search keywords string (default: '')
//   countryCode     — Two-letter country code (default: "ID" for Indonesia)
//   pageSize        — Results per page (default: 30)
//   maxPages        — Maximum pages (default: 3)
//   graphqlQuery    — Custom GraphQL query string (default: the built-in query)
//
// Thin binding onto the json_api adapter family (ADR-0015 et seq.) — all
// behavior lives in adapter-families/json-api.mjs. See
// providers/_glints-recipe.mjs for the recipe config and documented parity
// gaps vs the legacy hand-written GraphQL client.

import { fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';
import { GLINTS_RECIPE_CONFIG } from './_glints-recipe.mjs';

/** @type {Provider} */
export default {
  id: 'glints',

  detect(_entry) {
    // Glints is a job board aggregator, not a company ATS — auto-detection
    // is intentionally not supported; use `provider: glints` explicitly.
    return null;
  },

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, GLINTS_RECIPE_CONFIG);
  },
};

/** Pure mapper — kept for any direct import of the old shape. */
export function parseGlintsResponse(json, entry) {
  return mapJobs(json, entry, GLINTS_RECIPE_CONFIG);
}
