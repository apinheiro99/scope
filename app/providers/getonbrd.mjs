// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Get on Board provider — thin recipe binding over the json_api adapter
// family (adapter-families/json-api.mjs, ADR-0015). Board-wide feed for the
// tech "programming" category
// (https://www.getonbrd.com/api/v0/categories/programming/jobs). Public,
// zero-auth JSON:API. `expand[]=company` embeds the company so its name is
// available at the list level. Pages are fetched via the family's generic
// pagination capability until one comes back short/empty or the page cap is
// reached (default 3, override with `max_pages` on the portal entry).
//
// Wire in via a `job_boards:` entry with `provider: getonbrd`.

import { fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';

const FEED_BASE = 'https://www.getonbrd.com/api/v0/categories/programming/jobs';

export const GETONBRD_RECIPE = {
  fixedUrl: FEED_BASE,
  allowedHosts: ['www.getonbrd.com'],
  arrayPath: 'data',
  requireArrayShape: true,
  errorPrefix: 'getonbrd',
  titleRequired: true,
  // url = links.public_url, host-locked to www.getonbrd.com (off-host/non-https drops the row).
  urlFallbackChain: ['links.public_url'],
  urlAllowedHosts: ['www.getonbrd.com'],
  fields: {
    title: 'attributes.title',
    url: 'links.public_url',
    company: 'attributes.company.data.attributes.name',
    location: 'attributes.countries', // array → auto-joined with ", " (see locationArraySeparator default)
    postedAt: 'attributes.published_at',
  },
  postedAtSecondsToMs: true,
  companyDefault: 'Get on Board',
  // remote===true means "Remote" REPLACES location entirely (never joined with
  // a country list) — the generic remoteAppend capability appends instead, so
  // this uses locationRemoteOverride (replace-not-append), added for this shape.
  locationRemoteOverride: { flagPath: 'attributes.remote', literal: 'Remote' },
  pagination: {
    pageParam: 'page',
    perPageParam: 'per_page',
    perPage: 100,
    extraParams: { 'expand[]': 'company' },
    maxPagesDefault: 3,
    maxPagesCap: 50,
    maxPagesField: 'max_pages',
  },
};

/** @type {Provider} */
export default {
  id: 'getonbrd',

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, GETONBRD_RECIPE);
  },
};

/** Pure mapper — kept for any direct import of the old shape. */
export function parseGetonbrdResponse(json, entry = {}) {
  return mapJobs(json, entry, GETONBRD_RECIPE);
}
