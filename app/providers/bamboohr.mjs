// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// BambooHR provider — thin recipe binding onto adapter-families/json-api.mjs.
// Same public tenant-list API this file used to fetch by hand; see
// adapter_recipes.name = 'bamboohr-pilot' (family: json_api) for the config.

import { resolveApiUrl, fetchJsonApi, mapJobs } from '../adapter-families/json-api.mjs';

const CONFIG = {
  hostPattern: '^[a-z0-9][a-z0-9-]*\\.bamboohr\\.com$',
  urlPattern: {
    regex: '^https://([a-z0-9][a-z0-9-]*\\.bamboohr\\.com)',
    template: 'https://{1}/careers/list',
  },
  applyUrlPatternToApi: true,
  arrayPath: 'result',
  errorPrefix: 'bamboohr',
  titleRequired: true,
  fields: {
    title: 'jobOpeningName',
    url: 'id',
    urlTemplate: 'https://{root}/careers/{value}',
    location: 'location.__unset',
  },
  locationFallbackParts: [{ path: 'location.city' }, { path: 'location.state' }],
  remoteAppend: { flagPath: 'isRemote', literal: 'Remote', skipIfRegex: 'remote' },
};

/** @type {Provider} */
export default {
  id: 'bamboohr',

  detect(entry) {
    const url = resolveApiUrl(entry, CONFIG);
    return url ? { url } : null;
  },

  async fetch(entry, ctx) {
    return fetchJsonApi(entry, ctx, CONFIG);
  },
};

/**
 * Parse a BambooHR `/careers/list` response. Exported for unit tests — kept
 * as a synchronous wrapper over the shared mapJobs() so the existing test
 * suite (`tests/providers/bamboohr.test.mjs`) keeps working unchanged.
 * @param {any} json
 * @param {string} companyName
 * @param {string} origin  e.g. "https://acme.bamboohr.com"
 */
export function parseBambooHRResponse(json, companyName, origin) {
  return mapJobs(json, { name: companyName, careers_url: `${origin}/careers` }, CONFIG);
}
