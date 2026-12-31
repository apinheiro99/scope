// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// RemoteOK provider — board-wide aggregator feed (https://remoteok.com/api).
// Returns the latest ~100 remote postings as a JSON array; index 0 is a
// {last_updated, legal} metadata object, dropped naturally because it has no
// `position`/`url`. scan.mjs applies the configured title_filter/location_filter.
// Thin binding onto the json_api adapter family (ADR-0015) — all behavior
// lives in adapter-families/json-api.mjs.
//
// Wire in via a `job_boards:` entry with `provider: remoteok`.
// RemoteOK API ToS asks for a follow link-back when republishing — N/A for
// private scanning, but don't redistribute this feed publicly without it.

import { fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';

const FEED_URL = 'https://remoteok.com/api';

export const REMOTEOK_RECIPE = {
  fixedUrl: FEED_URL,
  allowedHosts: ['remoteok.com'],
  urlRequireAbsolute: true,
  titleRequired: true,
  requireArrayShape: true,
  errorPrefix: 'remoteok',
  fields: { title: 'position', url: 'url', location: 'location', company: 'company' },
  companyDefault: 'RemoteOK',
};

/** @type {Provider} */
export default {
  id: 'remoteok',

  /**
   * @param {{ name?: string }} entry - The job_boards entry being processed.
   * @param {{ fetchJson: (url: string, opts?: { redirect?: 'error'|'follow'|'manual' }) => Promise<any> }} ctx - HTTP context.
   */
  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, REMOTEOK_RECIPE);
  },
};

/** Pure mapper — kept for any direct import of the old shape (none currently in repo). */
export function parseRemoteokResponse(json, entry = {}) {
  return mapJobs(json, entry, REMOTEOK_RECIPE);
}
