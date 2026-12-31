// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Landing.jobs provider — board-wide aggregator feed (tech, Europe-focused):
// https://landing.jobs/api/v1/jobs. Response shape: a JSON ARRAY of
//   { id, title, url, locations: [{ city, country_code }], remote, published_at,
//     created_at, type, tags, gross_salary_low, gross_salary_high, ... }
//
// The v1 feed carries no company-name field — the employer slug only appears
// in the posting URL path (`https://landing.jobs/at/<slug>/<job>`), so
// `company` is derived best-effort from that slug (humanized) via
// companyFromUrlPathSegment. Thin binding onto the json_api adapter family
// (ADR-0015) — all behavior lives in adapter-families/json-api.mjs.
//
// Wire in via a `job_boards:` entry with `provider: landingjobs`.

import { fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';

const FEED_URL = 'https://landing.jobs/api/v1/jobs';

export const LANDINGJOBS_RECIPE = {
  fixedUrl: FEED_URL,
  allowedHosts: ['landing.jobs'],
  urlAllowedHosts: ['landing.jobs'],
  requireArrayShape: true,
  titleRequired: true,
  errorPrefix: 'landingjobs',
  companyFromUrlPathSegment: { afterSegment: 'at', humanize: true },
  companyDefault: 'Landing.jobs',
  fields: {
    title: 'title',
    url: 'url',
    location: 'location', // no such key on a landingjobs job → always '' → locationFallbackParts assembles it
    postedAt: ['published_at', 'created_at'],
  },
  locationFallbackParts: [
    { path: 'locations.0.city' },
    { path: 'locations.0.country_code' },
  ],
  remoteAppend: { flagPath: 'remote', literal: 'Remote' },
};

/** @type {Provider} */
export default {
  id: 'landingjobs',

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, LANDINGJOBS_RECIPE);
  },
};

/** Pure mapper — kept for any direct import of the old shape. */
export function normalizeLandingJob(j, fallbackCompany) {
  const rows = mapJobs([j], { name: fallbackCompany }, LANDINGJOBS_RECIPE);
  return rows[0] || null;
}

/** Company-from-URL-slug helper, exposed standalone for unit tests. */
export function companyFromUrl(url) {
  // Re-derive directly (mapJobs doesn't expose the raw helper) — must match
  // adapter-families/json-api.mjs's companyFromUrlPathSegment exactly.
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return '';
  }
  const segs = parsed.pathname.split('/').filter(Boolean);
  const idx = segs.indexOf('at');
  const slug = idx >= 0 ? segs[idx + 1] : undefined;
  if (!slug) return '';
  return slug.replace(/[-_]+/g, ' ').trim().replace(/\b\w/g, (c) => c.toUpperCase());
}
