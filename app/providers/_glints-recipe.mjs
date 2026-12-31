// @ts-check
// json_api recipe config for the glints provider — pure declarative data,
// also seeded verbatim as the `glints-pilot` row's config_json in
// adapter_recipes. Reuses the same keywordPaged `entryPath` body-placeholder
// capability phenom introduced this session (searchKeywords/countryCode/
// pageSize/graphqlQuery, each with a documented default) plus the existing
// config.headers capability (ADR-0019) for the browser-UA/origin/referer
// firewall requirement.
//
// Known limitations vs the legacy hand-written provider (documented, not
// silently dropped):
//  - the API endpoint is pinned to the literal
//    'https://glints.com/api/v2-alc/graphql' — an `entry.api` override
//    pointing at a DIFFERENT trusted host (e.g. www.glints.com, glints.id)
//    is still host-validated (assertAllowedHost) but the public job URL is
//    always built against glints.com, not re-derived from that alternate
//    host the way the legacy provider's deriveBaseUrl() did. No live glints
//    entry sets a non-default api: today.
//  - keywordPaged has no shape-validation/throw on a malformed response (no
//    requireArrayShape equivalent on this pagination strategy) — an
//    unexpected payload (e.g. missing searchJobsV3) silently maps to zero
//    jobs and ends the walk, instead of the legacy provider's throw. Same
//    pre-existing engine gap tkms's and nofluffjobs's recipes already
//    carry (ADR-0020/0021); closing it is future engine work, out of this
//    session's scope.
//  - no short-page length check (`jobsInPage.length < pageSize`) — relies
//    entirely on `hasMore` (stopOnFalsyPath) to end the walk, same as the
//    legacy provider's own primary stop condition, but without its
//    redundant length-based backstop.
import { BROWSER_LIKE_USER_AGENT } from './_http.mjs';

const DEFAULT_GRAPHQL_QUERY = `
query searchJobsV3($data: JobSearchConditionInput!) {
  searchJobsV3(data: $data) {
    jobsInPage {
      id
      title
      company {
        name
        brandName
      }
      city {
        name
      }
      country {
        code
        name
      }
      salaries {
        salaryType
        salaryMode
        maxAmount
        minAmount
        CurrencyCode
      }
      createdAt
    }
    expInfo
    hasMore
  }
}`;

export const GLINTS_RECIPE_CONFIG = {
  errorPrefix: 'glints',
  allowedHosts: ['glints.com', 'www.glints.com', 'glints.id'],
  urlPattern: {
    // Matches unconditionally (including an absent careers_url) — glints is
    // explicit-provider-only with a single default endpoint, no per-tenant
    // slug to capture. entry.api, when set, is validated by assertAllowedHost
    // in resolveApiUrl's own entry.api branch BEFORE this pattern is ever
    // consulted, so a malicious api: still gets rejected.
    regex: '.*',
    template: 'https://glints.com/api/v2-alc/graphql',
  },
  headers: {
    'user-agent': BROWSER_LIKE_USER_AGENT,
    origin: 'https://glints.com',
    referer: 'https://glints.com/id/opportunities/jobs/explore',
  },
  arrayPath: 'data.searchJobsV3.jobsInPage',
  titleRequired: true,
  fields: {
    title: 'title',
    url: 'id',
    urlTemplate: 'https://glints.com/id/opportunities/jobs/{value}',
    location: 'city.name',
    postedAt: 'createdAt',
  },
  companyFallbackChain: ['company.name', 'company.brandName'],
  pagination: {
    strategy: 'keywordPaged',
    defaultKeywords: [''],
    method: 'POST',
    perPage: 30,
    stopOnFalsyPath: 'data.searchJobsV3.hasMore',
    interPageDelayMs: 300,
    maxPagesField: 'maxPages',
    maxPagesDefault: 3,
    maxPagesCap: 100,
    bodyTemplate: {
      operationName: 'searchJobsV3',
      query: { entryPath: 'graphqlQuery', default: DEFAULT_GRAPHQL_QUERY },
      variables: {
        data: {
          SearchTerm: { entryPath: 'searchKeywords', default: '' },
          CountryCode: { entryPath: 'countryCode', default: 'ID' },
          includeExternalJobs: true,
          pageSize: { entryPath: 'pageSize', default: 30 },
          page: '{page}',
        },
      },
    },
  },
};
