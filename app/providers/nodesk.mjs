// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// NoDesk provider — thin recipe binding over the rss_feed adapter family
// (adapter-families/rss-feed.mjs, ADR-0015). Board-wide public RSS feed
// (https://nodesk.co/remote-jobs/index.xml), no-auth, XML. NoDesk encodes
// the company inside the title as "Role at Company" — no dedicated tag.
//
// Wire in via a `job_boards:` entry with `provider: nodesk`.

import { fetchRssFeed, mapItems } from '../adapter-families/rss-feed.mjs';

export const NODESK_RECIPE = {
  feedUrl: 'https://nodesk.co/remote-jobs/index.xml',
  trustedHost: 'nodesk.co',
  errorPrefix: 'nodesk',
  fields: {
    url: 'link',
    title: 'title',
    postedAt: 'pubDate',
  },
  titleSplit: { pattern: 'at' },
  companyDefault: 'NoDesk',
};

/** @type {Provider} */
export default {
  id: 'nodesk',

  detect(entry) {
    return entry?.provider === 'nodesk' ? { url: NODESK_RECIPE.feedUrl } : null;
  },

  async fetch(entry, ctx) {
    return fetchRssFeed(entry, ctx, NODESK_RECIPE);
  },
};

/** Pure mapper — kept for any direct import of the old shape. */
export function parseNodeskFeed(xml, defaultCompany = 'NoDesk') {
  return mapItems(xml, { ...NODESK_RECIPE, companyDefault: defaultCompany }, {});
}
