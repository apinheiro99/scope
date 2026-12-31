// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Greenhouse provider — now a thin recipe binding over the json_api adapter
// family (adapter-families/json-api.mjs, ADR-0015), including the
// secondaryEnrichment capability that reproduces the old buildOfficeMap()/
// officesUrlFor() two-request office lookup for boards that hide the city in
// offices[] and only report a work-model string ("Hybrid") on the job list.
// All behavior lives in the generic engine; this file only carries the
// greenhouse-specific recipe data plus the Provider `id`/`detect` shape
// scan.mjs's registry requires.

import { resolveApiUrl, fetchJsonApi, isWorkModelOnly, enrichmentUrlFor, buildEnrichmentMap } from '../adapter-families/json-api.mjs';

const RECIPE = {
  allowedHosts: [
    'boards-api.greenhouse.io',
    'boards.greenhouse.io',
    'job-boards.greenhouse.io',
    'job-boards.eu.greenhouse.io',
  ],
  urlPattern: {
    regex: '(?:job-)?boards(?:\\.eu)?\\.greenhouse\\.io/([^/?#]+)',
    template: 'https://boards-api.greenhouse.io/v1/boards/{1}/jobs',
  },
  arrayPath: 'jobs',
  fields: { title: 'title', url: 'absolute_url', location: 'location.name', postedAt: 'first_published' },
  secondaryEnrichment: {
    replaceSegment: 'jobs',
    urlSuffix: '/offices',
    triggerFieldTest: 'workModelOnly',
    walkArrayPath: 'offices',
    childListPath: 'departments',
    leafListPath: 'jobs',
    leafIdField: 'id',
    nodeNameField: 'name',
    childrenField: 'children',
  },
};

// Thin greenhouse-shaped wrappers over the generic engine helpers, kept for
// callers/tests that reference this provider's own office-enrichment
// behavior by name. No logic lives here — see adapter-families/json-api.mjs.
export { isWorkModelOnly };
export function officesUrlFor(apiUrl) {
  return enrichmentUrlFor(apiUrl, RECIPE);
}
export function buildOfficeMap(json) {
  return buildEnrichmentMap(json, RECIPE);
}

/**
 * Embed widget URLs (`/embed/job_board/js?for=acme`) name the board in `for`,
 * not in the path. Without this the board resolves to `embed` and 404s,
 * including on rows that already stored that endpoint as `api`.
 */
function normalizeEmbedEntry(entry) {
  const board = /greenhouse\.io\/embed\/[^#]*?[?&]for=([\w-]+)/.exec(entry?.careers_url ?? '')?.[1];
  return board ? { ...entry, api: undefined, careers_url: `https://boards.greenhouse.io/${board}` } : entry;
}

/** @type {Provider} */
export default {
  id: 'greenhouse',

  detect(entry) {
    try {
      const apiUrl = resolveApiUrl(normalizeEmbedEntry(entry), RECIPE);
      return apiUrl ? { url: apiUrl } : null;
    } catch {
      return null;
    }
  },

  async fetch(entry, ctx) {
    return fetchJsonApi(normalizeEmbedEntry(entry), ctx, RECIPE);
  },
};
