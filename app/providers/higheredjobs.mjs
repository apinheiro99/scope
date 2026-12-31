// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// HigherEdJobs provider — thin recipe binding over the rss_feed adapter
// family (adapter-families/rss-feed.mjs, ADR-0015/ADR-0016). Per-entry
// category feed (https://www.higheredjobs.com/rss/categoryFeed.cfm?catID=N,
// default catID=68 "Higher Education" when entry.cat_id is absent), no-auth,
// XML. Each item's <description> is "Institution Name (City, ST)" — the only
// source for company/location, no dedicated tags.
//
// Wire in via a `job_boards:` entry with `provider: higheredjobs`.

import { fetchRssFeed, mapItems } from '../adapter-families/rss-feed.mjs';

export const HIGHEREDJOBS_RECIPE = {
  feedUrlTemplate: 'https://www.higheredjobs.com/rss/categoryFeed.cfm?catID={value}',
  feedUrlField: 'cat_id',
  feedUrlDefault: 68,
  trustedHost: 'www.higheredjobs.com',
  errorPrefix: 'higheredjobs',
  fields: {
    url: 'link',
    title: 'title',
    postedAt: 'pubDate',
  },
  descriptionSplit: { tag: 'description', mode: 'parenSuffix' },
  companyDefault: 'HigherEdJobs',
};

function feedUrlFor(catId) {
  const catID = typeof catId === 'number' && Number.isFinite(catId) && catId > 0 ? catId : HIGHEREDJOBS_RECIPE.feedUrlDefault;
  return `https://www.higheredjobs.com/rss/categoryFeed.cfm?catID=${catID}`;
}

/** @type {Provider} */
export default {
  id: 'higheredjobs',

  detect(entry) {
    if (entry?.provider !== 'higheredjobs') return null;
    return { url: feedUrlFor(entry.cat_id) };
  },

  async fetch(entry, ctx) {
    return fetchRssFeed(entry, ctx, HIGHEREDJOBS_RECIPE);
  },
};

/** Pure mapper — kept for any direct import of the old shape. */
export function parseHigherEdJobsFeed(xml, defaultCompany = 'HigherEdJobs') {
  return mapItems(xml, { ...HIGHEREDJOBS_RECIPE, companyDefault: defaultCompany }, {});
}
