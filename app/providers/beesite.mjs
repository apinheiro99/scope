// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// beesite (milch & zucker GJB) provider — the search backend behind branded
// portals like jobs.mercedes-benz.com. The SPA calls a public, no-auth JSON
// endpoint on the tenant's *.app.beesite.de host:
//
//   GET {origin}/search?data={URL-encoded JSON}
//
// Facet criteria use tenant-internal numeric term codes, pinned via a
// portals.yml entry:
//   beesite:
//     searchCriteria:
//       - { CriterionName: PositionLocation.Country, CriterionValue: [329] }
//
// Thin binding onto the json_api adapter family (ADR-0015 et seq.) — all
// behavior lives in adapter-families/json-api.mjs. First consumer of
// config.pagination.jsonQueryParam (a GET request whose search criteria is
// JSON serialized into one query param, built via the same bodyTemplate/
// entryPath substitution pipeline POST boards already use) and
// config.pagination.offsetBase (1-based FirstItem). See
// providers/_beesite-recipe.mjs for the recipe config and its documented
// parity gaps vs the legacy hand-written parser.
//
// Host resolution (which host is trusted) stays here, not in the recipe —
// the recipe has no urlPattern/allowedHosts since the API URL is derived
// per-entry from careers_url/api, same precedence every other provider uses.

import { fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';
import { BEESITE_RECIPE_CONFIG } from './_beesite-recipe.mjs';

/** @param {import('./_types.js').PortalEntry} entry */
function resolveSearchApi(entry) {
  const raw = entry.api || entry.careers_url || '';
  if (typeof raw !== 'string' || !raw) return null;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.host.toLowerCase();
  if (host !== 'beesite.de' && !host.endsWith('.beesite.de')) return null;
  return `${u.origin}/search`;
}

/** @type {Provider} */
export default {
  id: 'beesite',

  detect(entry) {
    const url = entry.api || entry.careers_url || '';
    if (typeof url !== 'string') return null;
    return resolveSearchApi(entry) ? { url } : null;
  },

  async fetch(entry, ctx) {
    const apiUrl = resolveSearchApi(entry);
    if (!apiUrl) throw new Error(`beesite: cannot resolve search host for ${entry.name}`);
    return fetchJsonApi(entry, ctx, { ...BEESITE_RECIPE_CONFIG, fixedUrl: apiUrl });
  },
};

/** Pure mapper — kept for any direct import of the old shape. */
export function parseBeesiteResponse(json, companyName) {
  return mapJobs(json, { name: companyName }, BEESITE_RECIPE_CONFIG);
}
