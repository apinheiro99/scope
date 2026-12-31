// @ts-check
// json_api recipe config for the nofluffjobs provider — pure declarative
// data, also seeded verbatim as the `nofluffjobs-pilot` row's config_json in
// adapter_recipes. Kept as a small importable module (rather than only
// living in the DB) so providers/nofluffjobs.mjs and its tests can reference
// the exact same object the live fetch() uses.
//
// First consumer of the POST+URL-query-param hybrid pagination mode
// (config.pagination.pageQueryParam) and the totalPagesPath stop
// (config.pagination.totalPagesPath) — see adapter-families/json-api.mjs for
// what each key means. nofluffjobs POSTs a static search-DSL body but drives
// pagination via `?pageTo=N` on the URL, and stops on a reported total PAGE
// count (`totalPages`), not an item count — the same pages-vs-items unit
// trap flagged for jibeapply, now solved generically instead of per-provider.
//
// Known limitations vs the legacy hand-written provider (documented, not
// silently dropped):
//  - Only the "browse the whole board" criteriaSearch body (the legacy
//    provider's default/empty-filter mode) is migrated. The legacy
//    provider's second body mode — a raw free-text search string via
//    entry.search/entry.raw_search — is a structurally DIFFERENT POST body
//    (`{criteria:'', url:{searchParam}, rawSearch, pageSize, withSalaryMatch}`
//    vs this recipe's `{criteriaSearch:{...}, pageSize, withSalaryMatch}`),
//    not just a different field value — no declarative bodyTemplate
//    switch exists for a whole-shape change keyed on entry data, and
//    portals.yml has zero live nofluffjobs entries today (same caveat as
//    arbeitsagentur/tkms — parity rests on the ported fixture suite, not a
//    live A/B run). Revisit with a real bodyTemplate-selection mechanism if
//    a live entry needs raw_search.
//  - salaryCurrency/salaryPeriod/region/language/pageSize query params are
//    pinned literals (PLN/month/pl/pl-PL/20) instead of per-entry
//    entry.currency/salary_period/region/language/page_size overrides —
//    default-config parity, same tradeoff as tkms's pinned subclient/locale.
//  - location only reads the FIRST element of `location.places` (city, then
//    province, then country.name) — the legacy provider aggregates and
//    dedupes across every place in the array; a posting with 2+ places
//    collapses to just the first one here.
//  - job cap: legacy has no explicit MAX_JOBS, only entry.max_pages (default
//    5) × pageSize; this recipe enforces the same via maxPagesDefault/perPage.
//  - requireArrayShape is checked only on the engine's single-shot fetch
//    path, not inside fetchPaginatedKeywordPaged (a pre-existing engine gap,
//    shared by tkms) — a malformed response silently maps to zero jobs and
//    ends the walk instead of the legacy provider's throw.
//  - remoteAppend order: "Remote" is appended AFTER the resolved place
//    ("Kraków, Remote"), not prepended like the legacy provider
//    ("Remote, Kraków") — same literal content, different join order.
export const NOFLUFFJOBS_RECIPE_CONFIG = {
  errorPrefix: 'nofluffjobs',
  allowedHosts: ['nofluffjobs.com'],
  urlPattern: {
    regex: '^https://nofluffjobs\\.com(?:[/?#]|$)',
    template: 'https://nofluffjobs.com/api/search/posting',
  },
  arrayPath: 'postings',
  requireArrayShape: true,
  titleRequired: true,
  urlFallbackChain: [
    { path: 'url', template: 'https://nofluffjobs.com/pl/job/{value}' },
    { path: 'id', template: 'https://nofluffjobs.com/pl/job/{value}' },
  ],
  fields: {
    title: 'title',
    company: 'name',
    postedAt: 'posted',
    location: 'location.places.0.city',
  },
  locationFallbackParts: [
    { path: 'location.places.0.province' },
    { path: 'location.places.0.country.name' },
  ],
  remoteAppend: { flagPaths: ['fullyRemote', 'location.fullyRemote'], flagEquals: true, literal: 'Remote' },
  pagination: {
    strategy: 'keywordPaged',
    defaultKeywords: [''],
    method: 'POST',
    contentType: 'application/infiniteSearch+json',
    pageQueryParam: 'pageTo',
    totalPagesPath: 'totalPages',
    extraParams: {
      sort: 'newest',
      withSalaryMatch: 'true',
      pageSize: '20',
      salaryCurrency: 'PLN',
      salaryPeriod: 'month',
      region: 'pl',
      language: 'pl-PL',
    },
    perPage: 20,
    bodyTemplate: {
      criteriaSearch: {
        country: [], withSalaryMatch: [], city: [], more: [], employment: [],
        requirement: [], salary: [], jobPosition: [], applicationStatus: [],
        province: [], company: [], id: [], category: [], keyword: [],
        jobLanguage: [], seniority: [],
      },
      pageSize: '{perPage}',
      withSalaryMatch: true,
    },
    maxPagesField: 'max_pages',
    maxPagesDefault: 5,
    maxPagesCap: 50,
  },
};
