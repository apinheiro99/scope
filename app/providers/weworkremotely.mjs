// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// We Work Remotely provider — thin recipe binding over the rss_feed adapter
// family (adapter-families/rss-feed.mjs, ADR-0015). Board-wide public RSS
// feed (https://weworkremotely.com/remote-jobs.rss), no-auth, XML. Title is
// usually "Company: Role"; <region>/<category> supply location.
//
// Wire in via a `job_boards:` entry with `provider: weworkremotely`.

import { fetchRssFeed, mapItems } from '../adapter-families/rss-feed.mjs';

export const WWR_RECIPE = {
  feedUrl: 'https://weworkremotely.com/remote-jobs.rss',
  trustedHost: 'weworkremotely.com',
  errorPrefix: 'weworkremotely',
  fields: {
    url: 'link',
    title: 'title',
    postedAt: 'pubDate',
    location: ['region', 'category'],
  },
  titleSplit: { pattern: 'colon' },
  companyDefault: 'We Work Remotely',
};

/** @type {Provider} */
export default {
  id: 'weworkremotely',

  detect(entry) {
    return entry?.provider === 'weworkremotely' ? { url: WWR_RECIPE.feedUrl } : null;
  },

  async fetch(entry, ctx) {
    return fetchRssFeed(entry, ctx, WWR_RECIPE);
  },
};

/** Pure mapper — kept for any direct import of the old shape. */
export function parseWwrFeed(xml, defaultCompany = 'We Work Remotely') {
  return mapItems(xml, { ...WWR_RECIPE, companyDefault: defaultCompany }, {});
}
