// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */
/** @typedef {import('./_types.js').Job} Job */
//
// CryptocurrencyJobs — curated Web3/crypto job board. RSS 2.0, no auth.
// Thin recipe binding onto adapter-families/rss-feed.mjs — see
// providers/greenhouse.mjs for the pattern this follows. The recipe config
// lives in PostgreSQL adapter_recipes (id 'cryptocurrencyjobs-pilot');
// CONFIG below mirrors it for the pure-function exports below, which keep
// their original signatures for tests/providers/cryptocurrencyjobs.test.mjs.

import { mapItems } from '../adapter-families/rss-feed.mjs';

const FEED = 'https://cryptocurrencyjobs.co/index.xml';

export const CRYPTOCURRENCYJOBS_RECIPE = {
  feedUrl: FEED,
  trustedHost: 'cryptocurrencyjobs.co',
  errorPrefix: 'cryptocurrencyjobs',
  fields: { url: ['link', 'guid'], title: 'title', postedAt: 'pubDate' },
  titleSplit: { pattern: 'at' },
  companyDefault: '',
  locationLiteral: 'Remote',
  descriptionField: 'description',
  doubleDecodeEntities: true,
};

/**
 * Split "Role at Company" on the last " at " occurrence.
 * Falls back to an empty company when the pattern isn't found.
 * @param {string} raw
 * @returns {{ title: string; company: string }}
 */
export function splitTitle(raw) {
  const sep = ' at ';
  const idx = raw.lastIndexOf(sep);
  if (idx <= 0) return { title: raw, company: '' };
  return {
    title: raw.slice(0, idx).trim(),
    company: raw.slice(idx + sep.length).trim(),
  };
}

/**
 * Parse a CryptocurrencyJobs RSS document into normalized Job objects.
 * Exported for unit testing; fetch() wraps it around an HTTP fetch.
 * @param {string} xml
 * @returns {Job[]}
 */
export function parseCryptocurrencyJobsRss(xml) {
  return mapItems(xml, CRYPTOCURRENCYJOBS_RECIPE, {});
}

/** @type {Provider} */
export default {
  id: 'cryptocurrencyjobs',

  async fetch(_entry, ctx) {
    // redirect:'error' — refuse server-side redirects (SSRF hardening);
    // a failed fetch must THROW, not return [] (meituan/tencent contract).
    const xml = await ctx.fetchText(FEED, { redirect: 'error' });
    return parseCryptocurrencyJobsRss(xml);
  },
};
