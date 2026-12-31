// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */
import { makeHtmlListingProvider, resolveListUrl as resolveListUrlGeneric, parseListingPage } from '../adapter-families/html-listing.mjs';

// Heckler & Koch — thin html_listing recipe binding (cut over, see ADR-0017).
// The vacancy list at heckler-koch.com/de/Karriere/Stellenangebote is a Nuxt
// page whose job cards are SERVER-rendered, so a single bare-HTTP GET returns
// every posting. Recipe config lives here (and mirrored verbatim in
// adapter_recipes.config_json as hecklerkoch-pilot); behavior is generic.
const config = {
  trustedHost: 'heckler-koch.com',
  defaultPath: '/de/Karriere/Stellenangebote',
  listPathMatch: 'Stellenangebote',
  block: {
    mode: 'matchAll',
    pattern: '<a\\b[^>]*href="(https://karriere\\.heckler-koch\\.com/jobposting/([a-z0-9]+))"[\\s\\S]*?</a>',
  },
  fields: { idUrlFromBlockMatch: true, urlIsRelative: false, title: '<h3\\b[^>]*>([\\s\\S]*?)</h3>' },
  maxJobs: 500,
  errorPrefix: 'hecklerkoch',
};

/** @type {Provider} */
export default makeHtmlListingProvider('hecklerkoch', config);

// Legacy test/import surface — bound to this provider's config.
export function resolveListUrl(entry) {
  return resolveListUrlGeneric(entry, config);
}
export function parseListing(html) {
  return parseListingPage(html, '', config);
}
