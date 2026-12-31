// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

import { fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';
import { MEITUAN_RECIPE_CONFIG } from './_meituan-recipe.mjs';

// Meituan careers provider — thin recipe binding over the json_api family's
// generic keywordPaged engine (POST + nested body template + empty-retry
// variant). See adapter-families/json-api.mjs for the engine;
// ./_meituan-recipe.mjs for the config also seeded as the `meituan-pilot`
// row in adapter_recipes (config_json is data, not code).

/**
 * Parse one page of the getJobList payload. Exported for tests — pure,
 * synchronous, delegates field-mapping to the shared engine's mapJobs()
 * with the same config the live fetch() uses.
 * @param {any} json
 * @param {string} companyName
 * @returns {{ jobs: import('./_types.js').Job[], total: number }}
 */
export function parseMeituanResponse(json, companyName) {
  const jobs = mapJobs(json, { name: companyName }, MEITUAN_RECIPE_CONFIG);
  const total = Number(json?.data?.page?.totalCount) || 0;
  return { jobs, total };
}

/** @type {Provider} */
export default {
  id: 'meituan',

  detect(entry) {
    // Match the host, not a path segment, to avoid spoofed URLs.
    const url = entry.careers_url;
    if (typeof url !== 'string') return null;
    let u;
    try { u = new URL(url); } catch { return null; }
    if (u.protocol !== 'https:' || u.hostname !== 'zhaopin.meituan.com') return null;
    return { url };
  },

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, MEITUAN_RECIPE_CONFIG);
  },
};
