// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

import { fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';
import { TENCENT_RECIPE_CONFIG } from './_tencent-recipe.mjs';

// Tencent careers provider — thin recipe binding over the json_api family's
// generic keywordPaged engine. See adapter-families/json-api.mjs for the
// engine; ./_tencent-recipe.mjs for the config also seeded as the
// `tencent-pilot` row in adapter_recipes (config_json is data, not code).

/**
 * Parse one page of the careers.tencent.com Query API payload.
 * Exported for tests — pure, synchronous, delegates field-mapping to the
 * shared engine's mapJobs() with the same config the live fetch() uses.
 * @param {any} json
 * @param {string} companyName
 * @returns {{ jobs: import('./_types.js').Job[], total: number }}
 */
export function parseTencentResponse(json, companyName) {
  const jobs = mapJobs(json, { name: companyName }, TENCENT_RECIPE_CONFIG);
  const total = Number(json?.Data?.Count) || 0;
  return { jobs, total };
}

/** @type {Provider} */
export default {
  id: 'tencent',

  detect(entry) {
    const url = entry.careers_url;
    if (typeof url !== 'string') return null;
    let u;
    try { u = new URL(url); } catch { return null; }
    if (u.protocol !== 'https:' || u.hostname !== 'careers.tencent.com') return null;
    return { url };
  },

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, TENCENT_RECIPE_CONFIG);
  },
};
