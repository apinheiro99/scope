// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// join.com provider — now a thin recipe binding over the json_api adapter
// family (adapter-families/json-api.mjs, ADR-0015/0016). Reads jobs from a
// Next.js __NEXT_DATA__ blob embedded in SSR'd HTML (htmlEmbeddedJson),
// paginated via the "knownTotal" pagination strategy — the first page's own
// payload reports the true page count (pagination.pageCount), so the engine
// fetches exactly that many pages (capped) instead of stopping on a short
// page. The per-job URL is built from a template combining a per-job id
// (idParam) with a root-level field (company.domain) — urlTemplateRootField —
// falling back to the entry-derived slug (via the same urlPattern regex used
// for the base URL) when the payload doesn't carry a domain, exactly mirroring
// the original `state.company?.domain || slug` fallback.
// extractSlug()/extractNextData() are kept as standalone exports — small pure
// helpers reused by detect() and by tests, not business logic worth
// duplicating into the engine.

import { fetchJsonApi } from '../adapter-families/json-api.mjs';

export function extractSlug(url) {
  let parsed;
  try { parsed = new URL(url || ''); } catch { return null; }
  if (parsed.hostname.toLowerCase() !== 'join.com') return null;
  const match = parsed.pathname.match(/^\/companies\/([^/?#]+)/);
  return match?.[1] || null;
}

export function extractNextData(html) {
  if (typeof html !== 'string') return null;
  const match = html.match(/<script[^>]+__NEXT_DATA__[^>]*>([\s\S]*?)<\/script>/);
  if (!match) return null;
  try { return JSON.parse(match[1]); } catch { return null; }
}

export const JOIN_RECIPE = {
  urlPattern: {
    regex: '^https://join\\.com/companies/([^/?#]+)',
    template: 'https://join.com/companies/{1}',
  },
  allowedHosts: ['join.com'],
  errorPrefix: 'join',
  htmlEmbeddedJson: {
    pattern: '<script[^>]+__NEXT_DATA__[^>]*>([\\s\\S]*?)</script>',
    label: '__NEXT_DATA__',
  },
  arrayPath: 'props.pageProps.initialState.jobs.items',
  requireArrayShape: true,
  requireUrl: true,
  fields: {
    title: 'title',
    url: 'idParam',
    urlTemplate: 'https://join.com/companies/{root}/jobs/{value}',
    urlTemplateRootField: 'props.pageProps.initialState.company.domain',
    location: 'city.cityName',
  },
  pagination: {
    strategy: 'knownTotal',
    pageParam: 'page',
    startPage: 1,
    omitParamOnFirstPage: true,
    pageCountPath: 'props.pageProps.initialState.jobs.pagination.pageCount',
    maxPagesDefault: 50,
    maxPagesCap: 200,
    maxPagesField: 'max_pages',
  },
};

/** @type {Provider} */
export default {
  id: 'join',

  detect(entry) {
    return extractSlug(entry.careers_url) ? { url: entry.careers_url } : null;
  },

  async fetch(entry, ctx) {
    if (!extractSlug(entry.careers_url)) throw new Error('join: cannot extract slug from careers_url');
    return fetchJsonApi(entry, ctx, JOIN_RECIPE);
  },
};
