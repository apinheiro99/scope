// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// 4 Day Week provider — thin recipe binding over the json_api adapter family
// (adapter-families/json-api.mjs, ADR-0015). Board-wide aggregator of
// 4-day-week / reduced-hours roles, public zero-auth JSON API
// (https://4dayweek.io/api/jobs), page-number paginated (short-page stop).
//
// The feed carries no per-job URL — the canonical posting page is built from
// the job's slug (https://4dayweek.io/job/<slug>), validated against a safe
// token pattern before use (urlTemplateValuePattern).
//
// Wire in via a `job_boards:` entry with `provider: 4dayweek`.

import { fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';

const FEED_URL = 'https://4dayweek.io/api/jobs';
const TRUSTED_HOST = '4dayweek.io';

export const FOURDAYWEEK_RECIPE = {
  fixedUrl: FEED_URL,
  allowedHosts: [TRUSTED_HOST],
  arrayPath: 'jobs',
  requireArrayShape: true,
  errorPrefix: '4dayweek',
  titleRequired: true,
  dropIf: { path: 'is_expired', equals: true },
  fields: {
    title: 'title',
    url: 'slug',
    urlTemplate: `https://${TRUSTED_HOST}/job/{value}`,
    urlTemplateValuePattern: '^[A-Za-z0-9][A-Za-z0-9-]*$',
    location: 'location', // no such key on a 4dayweek job → always '' → locationFallbackParts assembles it
    postedAt: 'posted',
  },
  postedAtSecondsToMs: true,
  postedAtNumericOnly: true,
  locationFallbackParts: [{ path: 'locations.0.city' }, { path: 'locations.0.country' }],
  companyFallbackChain: ['company_name', 'company.name'],
  companyDefault: '4 Day Week',
  remoteAppend: {
    flagPaths: ['work_arrangement', 'locations.0.work_arrangement'],
    flagEquals: 'remote',
    literal: 'Remote',
  },
  pagination: { perPage: 25, maxPagesDefault: 3, maxPagesCap: 50, maxPagesField: 'max_pages' },
};

/** @param {string} url */
function assertFourDayUrl(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.hostname !== TRUSTED_HOST) {
    throw new Error(`4dayweek: untrusted hostname "${parsed.hostname}" — must be ${TRUSTED_HOST}`);
  }
}

/** @type {Provider} */
export default {
  id: '4dayweek',

  detect(entry) {
    if (!entry || typeof entry !== 'object') return null;
    if (entry.provider === '4dayweek') return { url: FEED_URL };
    if (entry.provider) return null;
    for (const value of [entry.api, entry.careers_url]) {
      if (typeof value !== 'string') continue;
      try {
        const parsed = new URL(value);
        if (parsed.protocol === 'https:' && parsed.hostname === TRUSTED_HOST) return { url: FEED_URL };
      } catch {
        // Ignore malformed URLs; another provider may still claim the entry.
      }
    }
    return null;
  },

  async fetch(entry, ctx) {
    assertFourDayUrl(FEED_URL);
    return fetchJsonApi(entry, ctx, FOURDAYWEEK_RECIPE);
  },
};

/** Pure mapper — kept for any direct import of the old shape (none currently in repo). */
export function normalize4dwJob(j, fallbackCompany) {
  const [job] = mapJobs({ jobs: [j] }, { name: fallbackCompany }, FOURDAYWEEK_RECIPE);
  return job || null;
}
