// @ts-check
// json_api recipe config for the smartrecruiters provider — pure declarative
// data, also seeded verbatim as the `smartrecruiters-pilot` row's
// config_json in adapter_recipes. First consumer of the GET-offset
// pagination capability (config.pagination.offsetParam), the ROI-rescoped
// item #3 from the adversarial review (2026-08-24): SmartRecruiters paginates
// by a 0-based ROW offset (`offset=(page-1)*limit`), not a raw page index,
// which shortPage's pageParam couldn't express until this session.
//
// Known limitations vs the legacy hand-written provider (documented, not
// silently dropped):
//  - the public job URL is always built from the tenant slug (captured from
//    careers_url/api via urlPattern) + posting id + title slug, rather than
//    first trying to parse+host-validate `j.ref` (the API's own self-link)
//    and only falling back to the synthesized form when `ref` is absent or
//    untrusted. In practice `ref`'s slug always matches the tenant slug, so
//    the resulting public URL is identical either way — but the extra trust
//    signal of validating `ref`'s host is not carried over. No live
//    smartrecruiters entry exists today (same zero-live-entry caveat as
//    tkms/nofluffjobs/arbeitsagentur), so this cannot regress a live scan.
//  - a posting with no usable title gets a "-job" slug suffix
//    (urlTemplateSlugField's literal-"job" fallback) instead of the legacy
//    provider's bare id with no trailing hyphen — cosmetic only, since
//    SmartRecruiters resolves the page by id alone (documented in the
//    legacy provider's own comment).
//  - the cosmetic title slug preserves the title's original casing
//    ("Senior-PM") instead of the legacy provider's lowercased form
//    ("senior-pm") — urlTemplateSlugField has no case-folding option.
//    Cosmetic only, same reasoning as above.
export const SMARTRECRUITERS_RECIPE_CONFIG = {
  errorPrefix: 'smartrecruiters',
  urlPattern: {
    regex: '^https://(?:careers|jobs)\\.smartrecruiters\\.com/([^/?#]+)',
    template: 'https://api.smartrecruiters.com/v1/companies/{1}/postings',
  },
  allowedHosts: ['api.smartrecruiters.com'],
  arrayPath: 'content',
  requireUrl: false, // legacy provider never drops a row for a missing url (id+ref both absent → url:"")
  fields: {
    title: 'name',
    url: 'id',
    urlTemplate: 'https://jobs.smartrecruiters.com/{root}/{value}-{slug}',
    urlTemplateSlugField: 'name',
    location: 'location.fullLocation',
  },
  locationFallbackParts: [{ path: 'location.city' }, { path: 'location.region' }, { path: 'location.country' }],
  remoteAppend: { flagPath: 'location.remote', literal: 'Remote' },
  pagination: {
    strategy: 'shortPage',
    offsetParam: 'offset',
    perPageParam: 'limit',
    perPage: 100,
    startPage: 1,
    extraParams: { status: 'PUBLIC' },
    maxPagesDefault: 50, // 50*100 = 5,000 postings, same safety cap as the legacy provider
  },
};
