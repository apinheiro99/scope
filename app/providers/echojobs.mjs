// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// EchoJobs provider — thin recipe binding over the json_api adapter family
// (adapter-families/json-api.mjs, ADR-0015). Board-wide public JSON feed of
// tech jobs aggregated from company ATS boards (https://echojobs.io/api/jobs).
// Public, zero-auth, paginated (?page=N&per_page=M).
//
// Each row's `url` is the ORIGINAL ATS posting (e.g. jobs.ashbyhq.com/…), so —
// unlike the feed host — job URLs are not pinned to echojobs.io; only the feed
// fetch is host-locked. The url is display-only and never server-fetched here.
//
// Uses the family's `locationValueMarker` capability (added this pass) for the
// remote_type-driven Hybrid marker / Remote fallback — previously bespoke
// per-provider logic, now expressible as a recipe (#2258 still enforced: a
// hybrid role always keeps a distinguishable "Hybrid" marker so
// location_filter.block: ["Hybrid"] stays matchable).
//
// Wire in via a `job_boards:` entry with `provider: echojobs`.

import { fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';

const FEED_BASE = 'https://echojobs.io/api/jobs';

export const ECHOJOBS_RECIPE = {
  fixedUrl: FEED_BASE,
  allowedHosts: ['echojobs.io'],
  arrayPath: 'jobs',
  requireArrayShape: true,
  errorPrefix: 'echojobs',
  titleRequired: true,
  urlHttpsOnly: true,
  fields: {
    title: 'title',
    url: 'url',
    company: 'company_name',
    location: 'locations',
    postedAt: 'posted_at',
  },
  companyDefault: 'EchoJobs',
  locationValueMarker: {
    fieldPath: 'remote_type',
    cases: [
      { equals: 'hybrid', mode: 'append', literal: 'Hybrid', separator: ' · ', skipIfRegex: '\\bhybrid\\b' },
      { equals: 'remote', mode: 'replaceIfEmpty', literal: 'Remote' },
    ],
  },
  pagination: {
    pageParam: 'page',
    perPage: 100,
    perPageParam: 'per_page',
    maxPagesDefault: 3,
    maxPagesCap: 50,
    maxPagesField: 'max_pages',
  },
};

/** @type {Provider} */
export default {
  id: 'echojobs',

  detect(entry) {
    return entry?.provider === 'echojobs' ? { url: FEED_BASE } : null;
  },

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, ECHOJOBS_RECIPE);
  },
};

/** Kept for tests/callers importing the old per-job normalizer name directly. */
export function normalizeEchojobsJob(j, fallbackCompany) {
  return mapJobs({ jobs: [j] }, { name: fallbackCompany }, ECHOJOBS_RECIPE)[0] ?? null;
}
