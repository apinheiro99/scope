// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Teamtailor provider — thin recipe binding over the rss_feed adapter family
// (adapter-families/rss-feed.mjs, ADR-0015/ADR-0016). Per-tenant public
// jobs.rss feed, derived from whichever host the entry's careers_url/api
// already carries. Auto-detection stays pinned to *.teamtailor.com; an
// explicit `provider: teamtailor` entry may use a branded careers domain
// that also serves the feed. Job <link>s are not host-restricted (they
// commonly live on a branded domain distinct from the feed host).

import { fetchRssFeed, mapItems } from '../adapter-families/rss-feed.mjs';

export const TEAMTAILOR_RECIPE = {
  feedUrlFromEntryHost: '/jobs.rss',
  hostPattern: '^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.teamtailor\\.com$',
  explicitProviderId: 'teamtailor',
  errorPrefix: 'teamtailor',
  urlHostUnrestricted: true,
  fields: {
    url: 'link',
    title: 'title',
    postedAt: 'pubDate',
  },
  locationCityCountry: {
    cityTag: 'tt:city',
    countryTag: 'tt:country',
    remoteTag: 'remoteStatus',
    remoteValues: ['fully', 'temporary'],
    remoteLiteral: 'Remote',
  },
  companyDefault: 'Teamtailor',
};

const TEAMTAILOR_HOST_RE = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)\.teamtailor\.com$/i;

function resolveFeedUrlForDetect(entry) {
  const raw = entry?.api || entry?.careers_url || '';
  if (typeof raw !== 'string' || !raw) return null;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (!TEAMTAILOR_HOST_RE.test(parsed.hostname)) return null;
  return `https://${parsed.hostname}/jobs.rss`;
}

/** @type {Provider} */
export default {
  id: 'teamtailor',

  detect(entry) {
    // Auto-detection never claims a branded host — only *.teamtailor.com.
    const url = resolveFeedUrlForDetect(entry);
    return url ? { url } : null;
  },

  async fetch(entry, ctx) {
    return fetchRssFeed(entry, ctx, TEAMTAILOR_RECIPE);
  },
};

/** Exported for tests: parse a Teamtailor feed body directly. */
export function parseTeamtailorFeed(xml, defaultCompany = 'Teamtailor') {
  return mapItems(xml, { ...TEAMTAILOR_RECIPE, companyDefault: defaultCompany }, {});
}
