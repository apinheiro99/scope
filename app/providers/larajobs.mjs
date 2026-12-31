// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// LaraJobs provider — thin recipe binding over the rss_feed adapter family
// (adapter-families/rss-feed.mjs, ADR-0015/ADR-0016). Board-wide public RSS
// feed (https://larajobs.com/feed), no-auth, XML. Each item carries a `job:`
// namespace with `<job:company>` and `<job:location>`, falling back to
// `<dc:creator>` then the entry name when the dedicated tag is absent.
//
// Wire in via a `job_boards:` entry with `provider: larajobs`.

import { fetchRssFeed, mapItems } from '../adapter-families/rss-feed.mjs';

export const LARAJOBS_RECIPE = {
  feedUrl: 'https://larajobs.com/feed',
  trustedHost: 'larajobs.com',
  errorPrefix: 'larajobs',
  fields: {
    url: 'link',
    title: 'title',
    postedAt: 'pubDate',
    location: 'job:location',
  },
  companyTag: ['job:company', 'dc:creator'],
  companyDefault: 'LaraJobs',
};

/** @type {Provider} */
export default {
  id: 'larajobs',

  detect(entry) {
    return entry?.provider === 'larajobs' ? { url: LARAJOBS_RECIPE.feedUrl } : null;
  },

  async fetch(entry, ctx) {
    return fetchRssFeed(entry, ctx, LARAJOBS_RECIPE);
  },
};

/** Pure mapper — kept for any direct import of the old shape. */
export function parseLarajobsFeed(xml, defaultCompany = 'LaraJobs') {
  return mapItems(xml, { ...LARAJOBS_RECIPE, companyDefault: defaultCompany }, {});
}
