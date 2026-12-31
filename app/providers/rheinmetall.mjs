// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */
import { makeHtmlListingProvider, resolveListUrl as resolveListUrlGeneric, parseListingPage } from '../adapter-families/html-listing.mjs';

// Rheinmetall — thin html_listing recipe binding (cut over, see ADR-0017).
// The public vacancy list at rheinmetall.com/{lang}/career/vacancies is a
// Nuxt app whose job cards are SERVER-RENDERED; plain ?page=N pagination
// works over bare HTTP. No JSON API is exposed. Recipe config lives here
// (mirrored verbatim in adapter_recipes.config_json as rheinmetall-pilot).
const config = {
  trustedHost: 'rheinmetall.com',
  defaultPath: '/en/career/vacancies',
  listPathMatch: '\\/career\\/vacancies\\/?$',
  block: { mode: 'split', marker: '<div class="flex gap-0.5 group">' },
  fields: {
    idUrl: 'href="(/[a-z]{2}/job/[^"]+/(\\d+))"',
    urlIsRelative: true,
    title: 'md:text-xl[^"]*">([\\s\\S]*?)</div>',
    titleFallbackFromUrlSlug: true,
    location: 'class="flex flex-wrap mr-6">([\\s\\S]*?)</div>',
    locationSeparator: '|',
  },
  pagination: { param: 'page', start: 1, maxPages: 150, maxJobs: 1500, delayMs: 150 },
  errorPrefix: 'rheinmetall',
};

/** @param {object} entry */
function resolveMaxPages(entry) {
  const v = entry?.max_pages;
  if (Number.isInteger(v) && v > 0) return { ...config, pagination: { ...config.pagination, maxPages: Math.min(v, config.pagination.maxPages) } };
  return config;
}

/** @type {Provider} */
const provider = makeHtmlListingProvider('rheinmetall', config);
export default {
  id: 'rheinmetall',
  detect: provider.detect,
  fetch: (entry, ctx) => {
    const boundProvider = makeHtmlListingProvider('rheinmetall', resolveMaxPages(entry));
    return boundProvider.fetch(entry, ctx);
  },
};

// Legacy test/import surface — bound to this provider's config.
export function resolveListUrl(entry) {
  return resolveListUrlGeneric(entry, config);
}
export function parseVacancies(html, origin) {
  return parseListingPage(html, origin, config).map((r) => ({ id: r.id, title: r.title, url: r.url, location: r.location }));
}
