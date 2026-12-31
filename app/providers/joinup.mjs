// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// joinup.ch provider — Swiss startup job platform (Typesense-backed Next.js).
// Thin recipe binding over adapter-families/json-api.mjs's `json_api` engine
// (htmlEmbeddedJson capability). Behavior lives in the engine; this file only
// carries id/detect() + the joinup-pilot recipe's shape for tests/typechecking.
// See ADR-0015/ADR-0016 in Atlas and adapter_recipes.config_json (recipe id
// "joinup-pilot") in PostgreSQL for the authoritative recipe.
//
// The browse page server-renders the newest page of results into __NEXT_DATA__
// at props.pageProps.serverState.initialResults.jobs.results[0].hits[]. The
// full board (~1000 jobs) lives behind a Typesense search key that is injected
// at runtime (not in the static bundle), so we read the SSR'd newest page —
// since results are created-DESC this reliably catches the latest postings,
// which is what a periodic scan needs. Most older joinup roles are also tracked
// directly via their company's ATS (Getro/Personio/Ashby/etc.).

import { fetchJsonApi } from '../adapter-families/json-api.mjs';

const BROWSE_URL = 'https://joinup.ch/browse/jobs';

export const JOINUP_RECIPE = {
  fixedUrl: BROWSE_URL,
  allowedHosts: ['joinup.ch'],
  htmlEmbeddedJson: {
    pattern: '<script id="__NEXT_DATA__"[^>]*>([\\s\\S]*?)</script>',
    label: '__NEXT_DATA__',
  },
  arrayPath: 'props.pageProps.serverState.initialResults.jobs.results.0.hits',
  requireArrayShape: false, // an absent path resolves to undefined; fetch() throws its own message via htmlEmbeddedJson instead
  requireUrl: true, // drops hits with no slug (mirrors the original `h.slug` filter)
  titleRequired: true, // drops hits with neither title nor headline
  fields: {
    title: 'title', // overridden per-row by titleFallbackChain below
    url: 'slug',
    urlTemplate: 'https://joinup.ch/job/{value}',
    company: 'startup',
    location: 'location',
    postedAt: 'created',
  },
  titleFallbackChain: ['title', 'headline'],
  locationObjectFields: ['name', 'city'],
  postedAtAutoScale: true,
  errorPrefix: 'joinup',
};

/** @type {Provider} */
export default {
  id: 'joinup',

  detect(entry) {
    let host;
    try { host = new URL(entry.careers_url || '').hostname; } catch { return null; }
    return /(^|\.)joinup\.ch$/i.test(host) ? { url: BROWSE_URL } : null;
  },

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, JOINUP_RECIPE);
  },
};
