// @ts-check
// json_api recipe config for the meituan provider — pure declarative data,
// also seeded verbatim as the `meituan-pilot` row's config_json in
// adapter_recipes. Kept as a small importable module (rather than only
// living in the DB) so providers/meituan.mjs and its tests can reference the
// exact same object the live fetch() uses — see adapter-families/json-api.mjs
// for what each key means.
export const MEITUAN_RECIPE_CONFIG = {
  errorPrefix: 'meituan',
  allowedHosts: ['zhaopin.meituan.com'],
  fixedUrl: 'https://zhaopin.meituan.com/api/official/job/getJobList',
  arrayPath: 'data.list',
  requireArrayShape: false,
  fields: {
    title: 'name',
    postedAt: ['refreshTime', 'firstPostTime'],
    location: 'cityList',
  },
  postedAtAutoScale: true,
  locationArrayNameField: 'name',
  locationArraySeparator: '/',
  titleRequired: true,
  urlFallbackChain: [
    { template: 'https://zhaopin.meituan.com/web/position/detail?jobUnionId={value}', path: 'jobUnionId' },
  ],
  companyDefault: '美团',
  descriptionJoin: [
    { arrayNamesPath: 'department', nameField: 'name', separator: '/', prefix: '部门: ' },
    { path: 'jobFamily', prefix: '序列: ' },
    { path: 'workYear', prefix: '经验: ' },
    { path: 'jobDuty', raw: true },
    { path: 'jobRequirement', raw: true },
  ],
  descriptionMaxLength: 4000,
  pagination: {
    strategy: 'keywordPaged',
    keywordsField: 'keywords',
    defaultKeywords: [''],
    method: 'POST',
    bodyTemplate: {
      page: { pageNo: '{page}', pageSize: '{perPage}' },
      keywords: '{keyword}',
      jobShareType: '1',
      jobType: [{ code: '3', subCode: [] }],
      cityList: [], department: [], jfJgList: [], typeCode: [], specialCode: [],
    },
    perPage: 100,
    totalPath: 'data.page.totalCount',
    interPageDelayMs: 400,
    emptyRetries: 2,
    retryBackoffMs: 1500,
    partialFailureTolerance: true,
    maxPagesField: 'max_pages',
    maxPagesDefault: 30,
    maxPagesCap: 9999,
  },
};
