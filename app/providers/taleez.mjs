// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */
import { fetchJsonApi, mapJobs, resolveApiUrl } from '../adapter-families/json-api.mjs';

// Taleez — thin json_api binding. Public tenant endpoint: /api/careez.
// The same config is versioned in config/adapter-manifest.json (taleez-pilot).
const HOST_RE = '^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.taleez\\.com$';
const RESERVED = new Set(['www', 'app', 'api', 'blog', 'files', 'static', 'help', 'aide', 'status']);

export const TALEEZ_RECIPE = {
  hostPattern: HOST_RE,
  urlPattern: {
    regex: '^https://([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.taleez\\.com)(?:[/?#]|$)',
    template: 'https://{1}/api/careez',
  },
  applyUrlPatternToApi: true,
  arrayPath: 'jobs',
  requireArrayShape: true,
  titleRequired: true,
  requireUrl: true,
  fields: {
    title: 'label',
    url: 'slug',
    urlTemplate: 'https://taleez.com/apply/{value}',
    urlTemplateEncodeValue: true,
    location: 'location.city',
    postedAt: ['creationDate', 'publishDate'],
  },
  postedAtAutoScale: true,
  locationFallbackParts: [{ path: 'location.region' }, { path: 'location.country' }],
  remoteAppend: { flagPath: 'remote', literal: 'Remote', skipIfRegex: '\\bremote\\b' },
  errorPrefix: 'taleez',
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
  id: 'taleez',
  detect(entry) {
    if (!tenant(entry)) return null;
    const url = resolveApiUrl(entry, TALEEZ_RECIPE);
    return url ? { url } : null;
  },
  fetch(entry, ctx) {
    if (!tenant(entry)) throw new Error(`taleez: cannot derive tenant board for ${entry?.name}`);
    return fetchJsonApi(entry, ctx, TALEEZ_RECIPE);
  },
};

export function parseTaleezResponse(json, companyName) {
  return mapJobs(json, { name: companyName }, TALEEZ_RECIPE);
}
