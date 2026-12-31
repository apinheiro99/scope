// @ts-check
// json_api recipe config for the amazon provider — pure declarative data,
// also seeded verbatim as the `amazon-pilot` row's config_json in
// adapter_recipes. First consumer of the GET-offset pagination cluster's
// remaining two capabilities (config.pagination.entryParamsPath,
// config.pagination.dedupStop) — the ROI-rescoped item #3 from the
// adversarial review (2026-08-24), amazon/oraclecloud/beesite session
// (2026-08-25). offsetParam itself already shipped for smartrecruiters.
//
// The three real blockers the adversarial review flagged beyond bracket
// arrays are all covered here:
//  - offset paging (`offset=page*result_limit`)         → config.pagination.offsetParam (already existed)
//  - entry.amazon.* dynamic per-entry query passthrough  → config.pagination.entryParamsPath (new)
//  - dedup-driven safety-net stop (`fresh === 0`)         → config.pagination.dedupStop (new)
// Bracket-array serialization (`key[]=v1&key[]=v2`) falls out of
// entryParamsPath automatically — any array value in the entry block is
// serialized that way, no separate capability.
//
// Known limitations vs the legacy hand-written provider (documented, not
// silently dropped):
//  - posted_date parsing does not collapse internal whitespace before
//    Date.parse ("July  3, 2026" — note the padded day) the way the legacy
//    provider explicitly did. V8's Date.parse tolerates the double space in
//    practice, but this is not a guaranteed cross-runtime behavior; a
//    genuinely unparseable date now falls through to `postedAt: undefined`
//    (the row is still kept) rather than being pre-cleaned. No whitespace-
//    collapse capability was added for this one cosmetic date-format quirk
//    (dangerous-generalization test #2/#5 fails: exactly one consumer).
//  - query-param ORDER differs from the legacy provider (which emits
//    entry.amazon.* keys first, then fills in missing base_query/loc_query/
//    sort): the recipe always emits base_query/loc_query/sort first (as
//    extraParams defaults), then any entry-only keys. HTTP query-string
//    order carries no semantic meaning for this API, so this is a byte-level
//    difference only.
//  - entry.amazon.* absolute-URL edge case: job_path resolution accepts an
//    absolute URL only over https (urlFallbackChain httpsOnly:true); the
//    legacy provider's regex accepted http OR https. amazon.jobs always
//    serves https in practice — no live entry exercises this path.
export const AMAZON_RECIPE_CONFIG = {
  errorPrefix: 'amazon',
  fixedUrl: 'https://www.amazon.jobs/en/search.json',
  allowedHosts: ['www.amazon.jobs'],
  arrayPath: 'jobs',
  fields: {
    title: 'title',
    locationFallbackChain: ['normalized_location', 'location'],
    company: 'company_name',
    postedAt: 'posted_date',
  },
  // search.json ships the description of every job in the same response (Story #272, Issue #253).
  passthroughFields: { description: 'description' },
  urlFallbackChain: [
    { path: 'job_path', httpsOnly: true },
    { path: 'job_path', rootRelativeOrigin: 'https://www.amazon.jobs' },
  ],
  pagination: {
    strategy: 'shortPage',
    offsetParam: 'offset',
    perPageParam: 'result_limit',
    perPage: 100,
    startPage: 0,
    extraParams: { base_query: '', loc_query: '', sort: 'recent' },
    entryParamsPath: 'amazon',
    dedupStop: true,
    maxPagesDefault: 20, // 20*100 = 2,000 postings, same safety cap as the legacy provider
  },
};
