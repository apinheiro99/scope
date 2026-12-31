// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// SmartRecruiters provider — hits the public postings API.
// Auto-detects from careers_url pattern
// `https://(careers|jobs).smartrecruiters.com/<slug>`. A tracked_companies
// entry can also set `provider: smartrecruiters` explicitly to bypass
// detection (useful when the public careers URL is a branded custom domain);
// entry.api pinning the SmartRecruiters slug takes precedence over
// careers_url, mirroring greenhouse/ashby.
//
// Thin binding onto the json_api adapter family (ADR-0015 et seq.) — all
// behavior lives in adapter-families/json-api.mjs. First consumer of the
// GET-offset pagination capability (config.pagination.offsetParam). See
// providers/_smartrecruiters-recipe.mjs for the recipe config and its
// documented parity gaps vs the legacy hand-written parser.

import { fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';
import { SMARTRECRUITERS_RECIPE_CONFIG } from './_smartrecruiters-recipe.mjs';

/** @type {Provider} */
export default {
  id: 'smartrecruiters',

  detect(entry) {
    for (const raw of [entry.api, entry.careers_url]) {
      if (typeof raw !== 'string' || !raw) continue;
      if (new RegExp(SMARTRECRUITERS_RECIPE_CONFIG.urlPattern.regex).test(raw)) return { url: raw };
    }
    return null;
  },

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, SMARTRECRUITERS_RECIPE_CONFIG);
  },
};

/**
 * Pure mapper — kept for any direct import of the old shape. `tenantSlug`
 * (default 'x') feeds {root} in the recipe's urlTemplate the same way a real
 * entry's careers_url would via urlPattern.
 */
export function parseSmartRecruitersResponse(json, companyName, tenantSlug = 'x') {
  return mapJobs(json, { name: companyName, careers_url: `https://careers.smartrecruiters.com/${tenantSlug}` }, SMARTRECRUITERS_RECIPE_CONFIG);
}
