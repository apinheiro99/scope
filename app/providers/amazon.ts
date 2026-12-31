// Amazon / AWS provider — hits the public amazon.jobs search JSON API.
// Auto-detects from a careers_url on `amazon.jobs`; the whole board is one
// global endpoint, so a tracked_companies entry narrows it with an `amazon:`
// config block whose keys are passed straight through as query params:
//
//   - name: Amazon / AWS
//     provider: amazon
//     amazon:
//       loc_query: Germany          # free-text location filter
//       base_query: machine learning  # optional keyword filter
//       category: software-development # optional facet (repeatable via array)
//
// Thin binding onto the json_api adapter family (ADR-0015 et seq.) — all
// behavior lives in adapter-families/json-api.mjs. First consumer of
// config.pagination.entryParamsPath and config.pagination.dedupStop. See
// providers/_amazon-recipe.mjs for the recipe config and its documented
// parity gaps vs the legacy hand-written parser.

// @ts-ignore -- plain JS module
import { fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';
// @ts-ignore -- plain JS module
import { AMAZON_RECIPE_CONFIG } from './_amazon-recipe.mjs';
import type { Provider } from './_types.js';

const amazon: Provider = {
  id: 'amazon',

  detect(entry) {
    const url = entry.api || entry.careers_url || '';
    if (typeof url !== 'string') return null;
    // Match the host, not a path segment, to avoid spoofed URLs.
    try {
      const host = new URL(url).host.toLowerCase();
      // One global board: its identity is the recipe endpoint, never the posting URL.
      if (host === 'amazon.jobs' || host.endsWith('.amazon.jobs')) return { url: AMAZON_RECIPE_CONFIG.fixedUrl };
    } catch {
      /* not an absolute URL */
    }
    return null;
  },

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, AMAZON_RECIPE_CONFIG);
  },
};

export default amazon;

/** Pure mapper — kept for any direct import of the old shape. */
export function parseAmazonResponse(json: unknown, companyName: string) {
  return mapJobs(json, { name: companyName }, AMAZON_RECIPE_CONFIG);
}
