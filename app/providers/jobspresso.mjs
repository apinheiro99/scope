// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Jobspresso provider — thin recipe binding over the rss_feed adapter family
// (adapter-families/rss-feed.mjs, ADR-0015). Public WordPress jobs feed
// (https://jobspresso.co/?feed=job_feed), no-auth, XML.
//
// Wire in via a `job_boards:` entry with `provider: jobspresso`.

import { fetchRssFeed, mapItems } from '../adapter-families/rss-feed.mjs';

export const JOBSPRESSO_RECIPE = {
  feedUrl: 'https://jobspresso.co/?feed=job_feed',
  trustedHost: 'jobspresso.co',
  errorPrefix: 'jobspresso',
  fields: {
    url: 'link',
    title: 'title',
    postedAt: 'pubDate',
    location: 'job_listing:location',
  },
  companyTag: 'job_listing:company',
};

/** @type {Provider} */
export default {
  id: 'jobspresso',

  detect(entry) {
    return entry?.provider === 'jobspresso' ? { url: JOBSPRESSO_RECIPE.feedUrl } : null;
  },

  async fetch(_entry, ctx) {
    return fetchRssFeed(_entry, ctx, JOBSPRESSO_RECIPE);
  },
};

/** Pure mapper — kept for any direct import of the old shape. */
export function parseJobspressoFeed(xml) {
  return mapItems(xml, JOBSPRESSO_RECIPE, {});
}
