// @ts-check
// json_api recipe config for the tencent provider — pure declarative data,
// also seeded verbatim as the `tencent-pilot` row's config_json in
// adapter_recipes. Kept as a small importable module (rather than only living
// in the DB) so providers/tencent.mjs and its tests can reference the exact
// same object the live fetch() uses — see adapter-families/json-api.mjs for
// what each key means.
export const TENCENT_RECIPE_CONFIG = {
  errorPrefix: 'tencent',
  allowedHosts: ['careers.tencent.com'],
  fixedUrl: 'https://careers.tencent.com/tencentcareer/api/post/Query',
  arrayPath: 'Data.Posts',
  requireArrayShape: false,
  fields: {
    title: 'RecruitPostName',
    postedAt: 'LastUpdateTime',
    location: '__none__',
  },
  titleRequired: true,
  urlFallbackChain: [
    'PostURL',
    { template: 'https://careers.tencent.com/jobdesc.html?postId={value}', path: 'PostId' },
  ],
  companyDefault: '腾讯',
  locationFallbackParts: [
    { path: 'CountryName' },
    { path: 'LocationName' },
  ],
  locationPartsSeparator: '-',
  descriptionJoin: [
    { path: 'BGName', prefix: 'BG: ' },
    { path: 'CategoryName', prefix: '类别: ' },
    { path: 'RequireWorkYearsName', prefix: '经验: ' },
    { path: 'Responsibility', raw: true },
  ],
  postedAtCnDate: true,
  pagination: {
    strategy: 'keywordPaged',
    keywordsField: 'keywords',
    defaultKeywords: [''],
    keywordParam: 'keyword',
    pageParam: 'pageIndex',
    perPageParam: 'pageSize',
    perPage: 100,
    timestampParam: 'timestamp',
    extraParams: { language: 'zh-cn' },
    totalPath: 'Data.Count',
    interPageDelayMs: 250,
    partialFailureTolerance: true,
    maxPagesField: 'max_pages',
    maxPagesDefault: 20,
    maxPagesCap: 9999,
  },
};
