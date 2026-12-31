// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

import { fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';
import { ALIBABA_RECIPE_CONFIG } from './_alibaba-recipe.mjs';

// Alibaba Group careers provider — thin recipe binding over the json_api
// family's generic keywordPaged engine (POST + bodyTemplate + CSRF
// double-submit header + in-band success:false detection). See
// adapter-families/json-api.mjs for the engine; ./_alibaba-recipe.mjs for
// the config also seeded as the `alibaba-pilot` row in adapter_recipes
// (config_json is data, not code).

/**
 * Parse one page of the position/search payload. Exported for tests — pure,
 * synchronous, delegates field-mapping to the shared engine's mapJobs()
 * with the same config the live fetch() uses.
 * @param {any} json
 * @param {string} companyName
 * @returns {{ jobs: import('./_types.js').Job[], total: number }}
 */
export function parseAlibabaResponse(json, companyName) {
  const jobs = mapJobs(json, { name: companyName }, ALIBABA_RECIPE_CONFIG);
  const total = Number(json?.content?.totalCount) || 0;
  return { jobs, total };
}

/** @type {Provider} */
export default {
  id: 'alibaba',

  detect(entry) {
    // Match the host, not a path segment, to avoid spoofed URLs.
    const url = entry.careers_url;
    if (typeof url !== 'string') return null;
    let u;
    try { u = new URL(url); } catch { return null; }
    if (u.protocol !== 'https:' || u.hostname !== 'talent.alibaba.com') return null;
    return { url };
  },

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, ALIBABA_RECIPE_CONFIG);
  },
};
