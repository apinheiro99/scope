// @ts-check
// json_api recipe config for the alibaba provider — pure declarative data,
// also seeded verbatim as the `alibaba-pilot` row's config_json in
// adapter_recipes. Kept as a small importable module (rather than only
// living in the DB) so providers/alibaba.mjs and its tests can reference the
// exact same object the live fetch() uses — see adapter-families/json-api.mjs
// for what each key means.
export const ALIBABA_RECIPE_CONFIG = {
  errorPrefix: 'alibaba',
  allowedHosts: ['talent.alibaba.com'],
  fixedUrl: 'https://talent.alibaba.com/position/search',
  arrayPath: 'content.datas',
  requireArrayShape: false,
  fields: {
    title: 'name',
    postedAt: ['publishTime', 'modifyTime'],
    location: 'workLocations',
  },
  locationArraySeparator: '/',
  titleRequired: true,
  urlFallbackChain: [
    { template: 'https://talent.alibaba.com/off-campus/position-detail?positionId={value}', path: 'id' },
  ],
  companyDefault: '阿里巴巴',
  descriptionJoin: [
    { arrayNamesPath: 'categories', separator: '/', prefix: '类别: ' },
    { experienceRange: true, path: 'experience', unitSuffix: '年', rangeJoiner: '-', openSuffix: '年以上', underSuffix: '年以下', prefix: '经验: ' },
    { path: 'description', raw: true },
    { path: 'requirement', raw: true },
  ],
  descriptionMaxLength: 4000,
  pagination: {
    strategy: 'keywordPaged',
    keywordsField: 'keywords',
    defaultKeywords: [''],
    method: 'POST',
    bodyTemplate: {
      channel: 'group_official_site',
      language: 'zh',
      batchId: '',
      categories: '',
      deptCodes: [],
      key: '{keyword}',
      pageIndex: '{page}',
      pageSize: '{perPage}',
      regions: '',
      subCategories: '',
    },
    perPage: 100,
    totalPath: 'content.totalCount',
    csrfCookieHeader: { cookieName: 'XSRF-TOKEN', headerName: 'x-xsrf-token' },
    inBandErrorField: 'success',
    inBandErrorMessagePaths: ['errorMsg', 'errorCode'],
    interPageDelayMs: 300,
    partialFailureTolerance: true,
    maxPagesField: 'max_pages',
    maxPagesDefault: 50,
    maxPagesCap: 9999,
  },
};
