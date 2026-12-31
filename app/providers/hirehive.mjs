// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */
import { fetchJsonApi, mapJobs, resolveApiUrl } from '../adapter-families/json-api.mjs';

// HireHive — thin json_api binding. Public tenant endpoint: /api/v2/jobs.
// The same config is versioned in config/adapter-manifest.json (hirehive-pilot).
const HOST_RE = '^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.hirehive\\.com$';
const RESERVED = new Set(['www', 'app', 'accounts', 'apply']);

export const HIREHIVE_RECIPE = {
  hostPattern: HOST_RE,
  urlPattern: {
    regex: '^https://([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.hirehive\\.com)(?:[/?#]|$)',
    template: 'https://{1}/api/v2/jobs',
  },
  applyUrlPatternToApi: true,
  arrayPath: 'items',
  requireArrayShape: true,
  titleRequired: true,
  requireUrl: true,
  urlHttpsOnly: true,
  urlHostPattern: HOST_RE,
  fields: {
    title: 'title',
    url: 'hosted_url',
    location: 'location',
    postedAt: 'published_date',
  },
  passthroughFields: { description: 'description.text' },
  pagination: {
    strategy: 'shortPage',
    pageParam: 'page',
    perPageParam: 'page_size',
    perPage: 100,
    startPage: 1,
    stopOnFalsyPath: 'meta.has_next_page',
    interPageDelayMs: 200,
    maxPagesField: 'max_pages',
    maxPagesDefault: 20,
    maxPagesCap: 100,
  },
  errorPrefix: 'hirehive',
};

function tenant(entry) {
  const raw = typeof entry?.api === 'string' && entry.api ? entry.api : entry?.careers_url;
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || !new RegExp(HOST_RE).test(u.hostname)) return null;
    const label = u.hostname.split('.')[0].toLowerCase();
    return RESERVED.has(label) ? null : label;
  } catch { return null; }
}

/** @type {Provider} */
export default {
  id: 'hirehive',
  detect(entry) {
    if (!tenant(entry)) return null;
    const url = resolveApiUrl(entry, HIREHIVE_RECIPE);
    return url ? { url } : null;
  },
  fetch(entry, ctx) {
    if (!tenant(entry)) throw new Error(`hirehive: cannot derive tenant board for ${entry?.name}`);
    return fetchJsonApi(entry, ctx, HIREHIVE_RECIPE);
  },
};

export function parseHireHiveResponse(json, companyName) {
  return mapJobs(json, { name: companyName }, HIREHIVE_RECIPE);
}
