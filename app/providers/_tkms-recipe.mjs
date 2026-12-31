// @ts-check
// json_api recipe config for the tkms provider — pure declarative data, also
// seeded verbatim as the `tkms-pilot` row's config_json in adapter_recipes.
// Kept as a small importable module (rather than only living in the DB) so
// providers/tkms.mjs and its tests can reference the exact same object the
// live fetch() uses — see adapter-families/json-api.mjs for what each key
// means, in particular the POST-pagination completion kit
// (startPage/contentType/stopOnFalsyPath) this recipe is the first consumer
// of.
//
// Known limitations vs the legacy hand-written provider (documented, not
// silently dropped):
//  - subclient/locale are pinned literals ("tkms"/"en") in bodyTemplate
//    instead of per-entry entry.tkms.subclient/locale overrides — there is
//    only one known tenant on this platform today, so this is default-config
//    parity, same tradeoff as arbeitsagentur's staticHeaders migration.
//  - location: per-element fallback from `cityState` to a bare `city` when
//    `cityState` is absent is not expressible by locationArrayNameField
//    (single field name, no per-element fallback chain) — an element with
//    only `city` set contributes '' to the joined location instead of `city`.
//  - postedAt only reads `data.postingDate_timestamp` (epoch seconds); the
//    legacy provider also fell back to parsing the naive-ISO
//    `data.postingDate` string as UTC when the timestamp field was absent —
//    no dual numeric/string fallback exists for a single fields.postedAt
//    path, so a row with only the ISO field loses its postedAt instead.
//  - total job cap (legacy MAX_JOBS=1000) is now enforced only via the page
//    cap (maxPagesDefault=60 * perPage=20 = 1200 postings ceiling), not a
//    tighter mid-page cutoff.
//  - the cosmetic job-page slug is built from the RAW title field
//    (urlTemplateSlugField reads the unmapped job data, before
//    decodeHtmlEntities runs on the title output field), so "&amp;" in a
//    title survives as "-amp-" in the slug instead of the decoded "-" the
//    legacy provider produced. Cosmetic only — the id is what actually
//    resolves the posting (a stub slug resolves the same URL, verified).
export const TKMS_RECIPE_CONFIG = {
  errorPrefix: 'tkms',
  allowedHosts: ['jobs.tkmsgroup.com'],
  urlPattern: {
    regex: '^(https://jobs\\.tkmsgroup\\.com)(?:[/?#]|$)',
    template: '{1}/api/filter/query',
  },
  arrayPath: 'jobs',
  requireArrayShape: true,
  decodeHtmlEntities: true,
  titleRequired: true,
  postedAtSecondsToMs: true,
  fields: {
    title: 'data.title',
    url: 'data.id',
    urlTemplate: '{root}/en/job/{slug}/{value}',
    urlTemplateSlugField: 'data.title',
    urlTemplateEncodeValue: true,
    location: 'data.locations',
    postedAt: 'data.postingDate_timestamp',
  },
  locationArrayNameField: 'cityState',
  locationArraySeparator: ' / ',
  locationFallbackParts: [{ path: 'data.city' }, { path: 'data.country' }],
  pagination: {
    strategy: 'keywordPaged',
    defaultKeywords: [''],
    method: 'POST',
    startPage: 0,
    perPage: 20,
    bodyTemplate: { searchQuery: '', filter: {}, subclient: 'tkms', locale: 'en', page: '{page}' },
    stopOnFalsyPath: 'nextPage',
    interPageDelayMs: 150,
    maxPagesField: 'max_pages',
    maxPagesDefault: 60,
    maxPagesCap: 60,
  },
};
