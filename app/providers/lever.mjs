// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Lever provider — now a thin recipe binding over the json_api adapter
// family (adapter-families/json-api.mjs, ADR-0015). All behavior (URL
// derivation, SSRF host allowlist, field mapping, multi-location merge,
// description passthrough) lives in the generic engine; this file only
// carries the lever-specific recipe data plus the Provider `id`/`detect`
// shape scan.mjs's registry requires.

import { resolveApiUrl, fetchJsonApi } from '../adapter-families/json-api.mjs';

const RECIPE = {
  allowedHosts: ['api.lever.co', 'api.eu.lever.co'],
  urlPattern: {
    regex: '^https://jobs\\.((?:eu\\.)?lever\\.co)/([^/]+)',
    template: 'https://api.{1}/v0/postings/{2}',
  },
  arrayPath: '',
  requireUrl: false,
  postedAtNumericOnly: true,
  fields: {
    title: 'text',
    url: 'hostedUrl',
    location: 'categories.location',
    locationList: 'categories.allLocations',
    postedAt: 'createdAt',
  },
  passthroughFields: { description: 'descriptionPlain' },
};

/** @type {Provider} */
export default {
  id: 'lever',

  detect(entry) {
    try {
      const apiUrl = resolveApiUrl(entry, RECIPE);
      return apiUrl ? { url: apiUrl } : null;
    } catch {
      return null;
    }
  },

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, RECIPE);
  },
};
