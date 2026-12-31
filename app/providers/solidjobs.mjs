// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// SolidJobs provider — now a thin recipe binding over the json_api adapter
// family (adapter-families/json-api.mjs, ADR-0015). The careers_url IS the
// API endpoint verbatim (directUrlField), validated by the engine's shared
// host-allowlist + HTTPS checks. All behavior lives in the generic engine;
// this file only carries the solidjobs-specific recipe data plus the
// Provider `id`/`detect` shape scan.mjs's registry requires.
//
// Available divisions: it, engineering, marketing, sales, hr, logistics, finances, other
// API docs: https://solid.jobs/public-api/offers/{division}?campaign={campaign}

import { fetchJsonApi } from '../adapter-families/json-api.mjs';

const RECIPE = {
  errorPrefix: 'solidjobs',
  directUrlField: 'careers_url',
  allowedHosts: ['solid.jobs'],
  arrayPath: 'jobs',
  requireArrayShape: true,
  fields: { title: 'title', url: 'url', location: 'locations', company: 'company' },
  locationArraySeparator: ', ',
};

/** @type {Provider} */
export default {
  id: 'solidjobs',

  /**
   * Attempts to detect if the provider can handle the given entry by checking the careers_url.
   * The path-prefix check (`/public-api/offers/`) isn't expressible as an
   * engine capability today (no fetch()-level test depends on it — see
   * ADR-0015 Pass 12), so detect() stays hand-written here, same as every
   * other migrated provider's detect().
   * @param {{ careers_url?: string, name?: string }} entry - The configuration entry.
   * @returns {{url: string} | null} An object with the matched URL, or null if not matched.
   */
  detect(entry) {
    const url = entry.careers_url || '';
    try {
      const parsed = new URL(url);
      if (parsed.hostname === 'solid.jobs' && parsed.pathname.startsWith('/public-api/offers/'))
        return { url };
    } catch {}
    return null;
  },

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, RECIPE);
  },
};
