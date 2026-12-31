// @ts-check
// json_api recipe config for the rippling provider — pure declarative data,
// also seeded verbatim as the `rippling-pilot` row's config_json in
// adapter_recipes. Single-shot GET, top-level JSON array (arrayPath:"") —
// the adversarial review (2026-08-24) found this needs ZERO new engine
// capability: `arrayPath:""` already exists, slug safety folds into
// urlPattern's own regex capture group, and the job URL's host lock is
// urlAllowedHosts (jobicy.mjs-style).
//
// Known limitation vs the legacy hand-written provider: none identified —
// this is a like-for-like recipe-only migration.
export const RIPPLING_RECIPE_CONFIG = {
  errorPrefix: 'rippling',
  urlPattern: {
    // capture group 1 = the tenant slug (first path segment on
    // ats.rippling.com), constrained to the same safe token shape the
    // legacy provider enforced (SLUG_RE) so it can't inject extra path
    // segments or traversal into the derived API URL.
    regex: '^https://ats\\.rippling\\.com/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)(?:[/?#]|$)',
    template: 'https://api.rippling.com/platform/api/ats/v1/board/{1}/jobs',
  },
  allowedHosts: ['api.rippling.com'],
  arrayPath: '', // response is a top-level JSON array
  requireArrayShape: true,
  titleRequired: true,
  urlHttpsOnly: true,
  fields: {
    title: 'name',
    url: 'url',
    location: 'workLocation',
  },
  // workLocation can be either a plain string or an { id, label } object —
  // locationObjectFields reads the object case via the first present
  // sub-field, same as the legacy provider's jobLocation() precedence.
  locationObjectFields: ['label'],
  // Rippling always serves postings on ats.rippling.com (no custom-domain
  // case) — an off-host or non-https job URL is untrusted and the row is
  // dropped (requireUrl defaults to true).
  urlAllowedHosts: ['ats.rippling.com'],
};
