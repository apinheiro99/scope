// @ts-check
// json_api recipe config for the beesite provider — pure declarative data,
// also seeded verbatim as the `beesite-pilot` row's config_json in
// adapter_recipes. Confirms the adversarial review's finding (2026-08-24):
// percent-encoding is NOT beesite's blocker (a pre-encoded `?data=` value
// would fit `fixedUrl` verbatim); the real blocker is that FirstItem/
// CountItem/SearchCriteria/LanguageCode must be embedded in the SAME
// JSON-then-encoded query value that changes every page, which fixedUrl
// (static) can't express. Solved with config.pagination.jsonQueryParam — a
// transport switch that runs the existing bodyTemplate/entryPath
// substitution pipeline (already shipped for phenom/glints POST bodies) and
// places the built JSON in one query param instead of the request body —
// plus config.pagination.offsetBase for FirstItem's 1-based offset.
//
// Every other field (title decode+strip, url, location array-of-objects
// join, ISO postedAt date) is expressible with capabilities that already
// existed before this session — no new mapJobs-side surface at all.
// Tenant-specific facet codes (beesite.searchCriteria) stay recipe/config
// data, read per-entry via the same entryPath mechanism phenom/glints use —
// never TypeScript branching.
//
// Known limitations vs the legacy hand-written provider (documented, not
// silently dropped):
//  - MAX_JOBS (a 1,000-row cap applied AFTER dedup, independent of page
//    count) has no engine equivalent — maxPagesDefault:10 (10*100=1,000)
//    approximates it by page count instead of row count. A page that
//    contains fewer than 100 fresh rows (unlikely — beesite dedup collisions
//    are rare) could pull slightly under 1,000; a tenant with fewer than
//    1,000 total postings is unaffected either way.
//  - id-based cross-page dedup (MatchedObjectId / PositionID) is replaced by
//    url-based dedup (dedupStop keys on the mapped job's own url, i.e.
//    PositionURI) — equivalent in practice since PositionURI is unique per
//    posting, but not byte-identical if a tenant ever reused a URL across
//    two distinct MatchedObjectIds (not observed).
export const BEESITE_RECIPE_CONFIG = {
  errorPrefix: 'beesite',
  hostPattern: '^([a-z0-9-]+\\.)*beesite\\.de$',
  arrayPath: 'SearchResult.SearchResultItems',
  fields: {
    title: 'MatchedObjectDescriptor.PositionTitle',
    url: 'MatchedObjectDescriptor.PositionURI',
    location: 'MatchedObjectDescriptor.PositionLocation',
    postedAt: 'MatchedObjectDescriptor.PublicationStartDate',
  },
  decodeHtmlEntities: true,
  titleRequired: true,
  urlRequireAbsolute: true,
  locationArrayNameField: 'CityName',
  locationArraySeparator: ' / ',
  pagination: {
    strategy: 'shortPage',
    jsonQueryParam: 'data',
    perPage: 100,
    startPage: 0,
    offsetBase: 1,
    dedupStop: true,
    maxPagesDefault: 10, // 10*100 = 1,000 postings, approximating the legacy MAX_JOBS row cap
    bodyTemplate: {
      LanguageCode: { entryPath: 'beesite.languageCode', default: 'EN' },
      SearchParameters: {
        FirstItem: '{offset}',
        CountItem: '{perPage}',
        Sort: [{ Criterion: 'PublicationStartDate', Direction: 'DESC' }],
        MatchedObjectDescriptor: [
          'PositionID',
          'PositionTitle',
          'PositionURI',
          'PositionLocation.CityName',
          'PublicationStartDate',
        ],
      },
      SearchCriteria: { entryPath: 'beesite.searchCriteria', default: [] },
    },
  },
};
