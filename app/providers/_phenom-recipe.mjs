// @ts-check
// json_api recipe config for the phenom provider — pure declarative data,
// also seeded verbatim as the `phenom-pilot` row's config_json in
// adapter_recipes. First consumer of the keywordPaged `entryPath` body
// placeholder (adapter-families/json-api.mjs's substituteBodyTemplate):
// phenom's POST body needs per-tenant `lang`/`country`/`selected_fields`
// values (from a `phenom:` config block on the portal entry), each falling
// back to a documented default when the tenant doesn't set it — exactly the
// capability ADR-0020 scoped out as "more than that checkpoint's minimal
// scope" and this session implements.
//
// Known limitations vs the legacy hand-written provider (documented, not
// silently dropped):
//  - `global` (a boolean derived from `country === 'global'` in the legacy
//    provider) is pinned to the literal `true` — entryPath has no computed/
//    derived-value story (deliberately: computed fields are exactly the
//    "dangerous generalization" the adversarial review warned against for
//    policy derivations like this). The only verified live tenant (Allianz)
//    uses the default `global` country scope, so this is default-config
//    parity; a future non-global tenant needs either a live A/B check or a
//    second recipe.
//  - `urlPrefix` (the public job-page path prefix, default 'global/en' in
//    the legacy provider) is pinned to the literal 'global/en' rather than
//    a per-tenant `phenom.urlPrefix` override — no placeholder mechanism
//    exists for injecting a per-entry value into a urlTemplate literal
//    segment (entryPath only substitutes inside bodyTemplate). Cosmetic
//    only if wrong (the job page still resolves by jobId), same tier as
//    tkms's/nofluffjobs's pinned-literal gaps.
//  - the cosmetic job-page slug is built from the RAW title field (before
//    decodeHtmlEntities runs on the mapped `title` output), same documented
//    gap as tkms's urlTemplateSlugField.
//  - location assembly does not dedupe repeated city/state/country parts
//    the way the legacy provider's `[...new Set(parts)]` did — a posting
//    whose city equals its state (rare) would show a repeated part.
//  - the legacy provider's `fresh === 0` safety-net stop ("server ignored
//    `from`") has no engine equivalent; totalPath's own stop math is the
//    primary defense against an infinite/duplicate walk and was verified to
//    reproduce the legacy `(page+1)*PAGE_SIZE >= total` math exactly.
export const PHENOM_RECIPE_CONFIG = {
  errorPrefix: 'phenom',
  // Any http(s) origin is trusted verbatim — mirrors the legacy provider,
  // which validates only the URL's protocol (not a host allowlist): the
  // /widgets endpoint always lives on the SAME branded origin the portal
  // entry itself points at, so there is no separate host to allowlist.
  urlPattern: {
    regex: '^(https://[^/]+)(?:[/?#]|$)',
    template: '{1}/widgets',
  },
  // assertAllowedHost requires https and either allowedHosts or hostPattern
  // — '.*' trusts any hostname verbatim (mirrors the legacy provider, which
  // validated only the URL's protocol, not a host allowlist: the /widgets
  // endpoint always lives on the SAME branded origin the portal entry
  // itself points at, so there is no separate host to allowlist). Unlike
  // the legacy provider, http: origins are no longer accepted — https-only,
  // a strictly safer default; no known tenant needs plain http.
  hostPattern: '.*',
  arrayPath: 'refineSearch.data.jobs',
  decodeHtmlEntities: true,
  titleRequired: true,
  fields: {
    title: 'title',
    url: 'jobId',
    urlTemplate: '{root}/global/en/job/{value}/{slug}',
    urlTemplateEncodeValue: true, // a jobId containing "/" must not read back as an extra path segment
    urlTemplateSlugField: 'title',
    locationFallbackChain: ['location', 'cityStateCountry', 'cityState'],
    postedAt: ['postedDate', 'dateCreated'],
  },
  locationFallbackParts: [{ path: 'city' }, { path: 'state' }, { path: 'country' }],
  pagination: {
    strategy: 'keywordPaged',
    defaultKeywords: [''],
    method: 'POST',
    startPage: 0, // from = page * PAGE_SIZE, matching the legacy 0-based page counter
    perPage: 100,
    totalPath: 'refineSearch.totalHits',
    partialFailureTolerance: true, // rethrow only if the FIRST page never succeeds, same as the legacy provider
    interPageDelayMs: 150,
    maxPagesField: 'max_pages',
    maxPagesDefault: 20,
    maxPagesCap: 300,
    bodyTemplate: {
      lang: { entryPath: 'phenom.lang', default: 'en_global' },
      deviceType: 'desktop',
      country: { entryPath: 'phenom.country', default: 'global' },
      pageName: 'search-results',
      ddoKey: 'refineSearch',
      sortBy: '',
      subsearch: '',
      from: '{offset}',
      jobs: true,
      counts: true,
      all_fields: ['category', 'country', 'city'],
      size: '{perPage}',
      clearAll: false,
      jdsource: 'facets',
      isSliderEnable: false,
      pageId: 'page10',
      siteType: 'external',
      keywords: '{keyword}',
      global: true, // see "Known limitations" above
      selected_fields: { entryPath: 'phenom.selectedFields', default: {} },
      locationData: {},
    },
  },
};
