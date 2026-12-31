// @ts-check
import { randomUUID } from 'crypto';
import { sleep } from '../providers/_http.mjs';
import { decodeEntities } from '../providers/_html-entities.mjs';

// json_api adapter family — generic engine for "fetch one JSON endpoint,
// jobs live at a fixed path (or top-level array), map fields by JSON path".
// Covers providers/greenhouse.mjs and providers/lever.mjs today (both hit a
// single boards/postings JSON endpoint keyed off a host allowlist + a
// careers_url pattern). Behavior lives here; every provider particular
// (allowed hosts, URL derivation, JSON paths) is a recipe row in
// adapter_recipes.config_json — never new code.
//
// Recipe config shape (config_json):
// {
//   "allowedHosts": ["boards-api.greenhouse.io", ...], // static allowlist — OR:
//   "hostPattern": "^[a-z0-9][a-z0-9-]*\\.recruitee\\.com$", // per-tenant regex
//                                       // (multi-tenant subdomain providers, e.g.
//                                       // recruitee.mjs). Set exactly one of the two.
//   "urlPattern": { "regex": "...", "template": "https://.../{1}/jobs" },
//   "directUrlField": "careers_url",    // optional — use entry[field] AS the
//                                       // API URL verbatim (no urlPattern
//                                       // derivation, no entry.api override).
//                                       // A missing/empty field throws
//                                       // "<errorPrefix>: <field> required"
//                                       // instead of the generic "cannot
//                                       // derive API URL" (solidjobs.mjs-style).
//   "directUrlFields": ["api", "careers_url"], // optional — like directUrlField
//                                       // but tries each entry field in order,
//                                       // first non-empty wins, verbatim (no
//                                       // urlPattern derivation). comeet.mjs-style:
//                                       // the full API URL — including a
//                                       // per-tenant token — must already be
//                                       // pasted into either field.
//   "missingUrlMessage": "cannot derive API URL for {name} (set api: to the full careers-api positions URL)",
//                                       // optional — custom text for the
//                                       // no-URL-resolved error, in place of
//                                       // the default "<errorPrefix>: <field>
//                                       // required" / "cannot derive API URL
//                                       // for {name}" messages. "{name}" is
//                                       // replaced with entry.name.
//   "requiredPathPrefix": "/careers-api/", // optional — assertAllowedHost also
//                                       // requires the URL's pathname to start
//                                       // with this (comeet.mjs-style: one
//                                       // fixed host serves many paths, so the
//                                       // path prefix is the real trust
//                                       // boundary, not just the hostname).
//   "redactQueryParams": ["token"],     // optional — query-param names whose
//                                       // values assertAllowedHost's error
//                                       // messages redact to "REDACTED"
//                                       // (comeet.mjs-style: a per-tenant API
//                                       // token must never appear in a thrown
//                                       // error or a logged detect() url).
//   "errorPrefix": "solidjobs",         // optional — prefixes requireArrayShape/
//                                       // directUrlField error messages instead
//                                       // of the default "json_api".
//   "arrayPath": "jobs" | "",           // "" = response itself is the array
//   "requireUrl": true | false,         // default true (drop rows with no URL,
//                                       // greenhouse-style); false keeps every
//                                       // row even with url: "" (lever-style —
//                                       // never silently drops a posting)
//   "postedAtSecondsToMs": true | false, // default false — when true, a numeric
//                                       // postedAt field is epoch SECONDS and is
//                                       // multiplied by 1000 (arbeitnow.mjs-style).
//   "postedAtNumericOnly": true | false, // default false (parse a date-string
//                                       // postedAt field, greenhouse-style);
//                                       // true only accepts a raw epoch number
//                                       // and leaves a string postedAt undefined
//                                       // (lever-style — createdAt is always epoch ms)
//   "fields": {
//     "title":       "title",
//     "url":         "absolute_url",
//     "location":    "location.name",
//     "postedAt":    "first_published",       // optional
//     "locationList": "categories.allLocations" // optional — array of extra
//                                               // location strings merged with
//                                               // `location` (dedup, case-insensitive,
//                                               // '; '-joined). Mirrors lever.mjs's
//                                               // resolveLocation()/remotli.mjs.
//   },
//   "urlFallbackChain": ["careers_url", "url"], // optional — instead of a single
//                                       // config.fields.url path, try these JSON
//                                       // paths on each job in order; first one
//                                       // that parses as a valid URL wins. Combine
//                                       // with urlHttpsOnly for display-only URLs
//                                       // that are never server-fetched (mirrors
//                                       // recruitee.mjs's careers_url→url fallback).
//   "urlHttpsOnly": true | false,       // default false — when true, a candidate
//                                       // URL (from urlFallbackChain or fields.url)
//                                       // is kept only if its protocol is https:;
//                                       // otherwise dropped to "" (not null — the
//                                       // row is still kept unless requireUrl).
//   "urlHostPattern": "^(?:[a-z0-9-]+\\.)?himalayas\\.app$", // optional — a
//                                       // per-candidate hostname regex applied
//                                       // in resolveUrlFromChain: a candidate
//                                       // whose hostname doesn't match is
//                                       // skipped (not thrown — try the next
//                                       // candidate), same as an unparsable
//                                       // URL. Distinct from config.hostPattern,
//                                       // which validates the single derived API
//                                       // endpoint and throws. Mirrors
//                                       // himalayas.mjs's per-candidate
//                                       // cleanHimalayasUrl() re-validation of
//                                       // both applicationLink and guid.
//   "locationRemoteOverride": {          // optional — when getPath(job, flagPath)
//     "flagPath": "attributes.remote",   // is truthy, location becomes exactly
//     "literal": "Remote"                // `literal`, REPLACING fields.location
//   },                                   // entirely (getonbrd.mjs-style; distinct
//                                        // from remoteAppend, which appends).
//   "locationArraySeparator": ", ",      // optional — when fields.location
//                                        // resolves to an array of strings, join
//                                        // with this (default ", "; getonbrd.mjs's
//                                        // countries list).
//   "locationFallbackParts": [           // optional — used ONLY when
//     { "path": "city" },                // getPath(job, fields.location) is falsy
//     { "path": "country" },             // (mirrors recruitee.mjs: prefer explicit
//     { "path": "remote", "literal": "Remote" } // `location`, else assemble from
//   ],                                   // city/country/remote). Each part with no
//                                        // "literal" contributes getPath(job, path)
//                                        // when truthy; each part WITH "literal"
//                                        // contributes that string when
//                                        // getPath(job, path) is truthy. Filtered
//                                        // non-empty, joined with ", ".
//   "locationValueMarker": {             // optional — generalizes remoteAppend
//     "fieldPath": "remote_type",         // to a MULTI-VALUE string field (not
//     "cases": [                          // just boolean): the field is read,
//       { "equals": "hybrid", "mode": "append", "literal": "Hybrid",
//         "separator": " · ", "skipIfRegex": "\\bhybrid\\b" },
//       { "equals": "remote", "mode": "replaceIfEmpty", "literal": "Remote" }
//     ]                                   // trimmed/lowercased, matched against
//   },                                    // each case's `equals` in order. First
//                                         // match applies: "append" joins
//                                         // `literal` onto a (possibly empty)
//                                         // location with `separator` (default
//                                         // ", "), skipping if `skipIfRegex`
//                                         // already matches the location;
//                                         // "replaceIfEmpty" sets location to
//                                         // `literal` only when it is still
//                                         // falsy. Mirrors echojobs.mjs's
//                                         // hybrid-marker/remote-fallback logic
//                                         // (#2258), generalized past a single
//                                         // boolean flag.
//   "passthroughFields": { "description": "descriptionPlain" }, // optional —
//     extra output fields copied verbatim from a JSON path (e.g. lever's
//     free full-description-in-listing payload).
//   "secondaryEnrichment": {           // optional — greenhouse-style two-request
//     "replaceSegment": "jobs",        // trailing URL segment that must match
//                                      // exactly (a single-job detail URL is declined)
//     "urlSuffix": "/offices",         // replaces replaceSegment (see enrichmentUrlFor)
//     "triggerFieldTest": "workModelOnly", // only pay for the 2nd request when
//                                      // at least one job's location matches
//     "walkArrayPath": "offices",      // nested tree: offices -> childListPath -> leafListPath
//     "childListPath": "departments",
//     "leafListPath": "jobs",
//     "leafIdField": "id",
//     "nodeNameField": "name",
//     "childrenField": "children"      // recurse into nested offices
//   },
//   "pagination": {                    // optional — page-number pagination over
//                                       // a board-wide feed (echojobs.mjs/
//                                       // arbeitnow.mjs/getonbrd.mjs-style):
//                                       // fetch page after page until one comes
//                                       // back short of `perPage` or the page
//                                       // cap is reached. Mutually exclusive
//                                       // with secondaryEnrichment (no provider
//                                       // needs both).
//     "pageParam": "page",              // query param carrying the page number
//     "offsetParam": "offset",          // optional — instead of pageParam, send a
//                                       // 0-based ROW offset ((page-startPage)*perPage)
//                                       // under this param name (smartrecruiters.mjs-
//                                       // style: `offset=100` on page 2 @ perPage:100).
//                                       // Mutually exclusive with pageParam (never both).
//     "startPage": 1,                   // first page number (default 1)
//     "perPage": 100,                   // rows per page; also the short-page threshold
//     "perPageParam": "per_page",       // optional — query param for perPage (omit to not send one)
//     "extraParams": { "expand[]": "company" }, // optional static query params, every page
//     "maxPagesDefault": 3,
//     "maxPagesCap": 50,
//     "maxPagesField": "max_pages",     // entry field name for a per-portal override
//     "strategy": "shortPage" | "knownTotal", // default "shortPage": stop on a
//                                       // page shorter than `perPage`. "knownTotal"
//                                       // (join.mjs-style): the first page's own
//                                       // payload reports the true page count —
//                                       // fetch exactly min(reported, cap, ctx.maxPages)
//                                       // pages, warn (not throw) when the cap (not
//                                       // ctx.maxPages) truncated a longer board.
//     "pageCountPath": "pagination.pageCount", // knownTotal only — JSON path (relative
//                                       // to htmlEmbeddedJson's parsed payload, or the
//                                       // raw JSON page) to the reported total page count
//     "omitParamOnFirstPage": false     // knownTotal only — first page fetched with no
//                                       // page query param at all (join.mjs: bare URL for
//                                       // page 1, "?page=N" from page 2)
//     "stopOnFalsyPath": "data.next_page_url" // shortPage only, optional — JSON path
//                                       // (relative to the raw page payload) whose
//                                       // falsy/absent value also stops pagination,
//                                       // in addition to (not instead of) the
//                                       // short-page-length check (flowxtra.mjs-style:
//                                       // stop on `!next_page_url || rows.length < perPage`).
//                                       // Also the mechanism for a boolean "hasMore"
//                                       // end-of-board flag (yourator.mjs-style):
//                                       // `stopOnFalsyPath: "payload.hasMore"` stops
//                                       // exactly when hasMore is false/absent, and
//                                       // (with no `perPage` set) a short intermediate
//                                       // page never stops the walk on its own.
//     "interPageDelayMs": 200            // shortPage only, optional — delay between page
//                                       // fetches (politeness), same mechanism as
//                                       // keywordPaged's interPageDelayMs.
//   }
// }
// shortPage also honors ctx.maxPages (verify-portals.mjs's bounded liveness probe) as a
// hard cap on top of the entry/default/cap resolution, same as knownTotal/keywordPaged.
// pagination + htmlEmbeddedJson may be combined: each page is fetched as HTML and
// its embedded JSON extracted via the same htmlEmbeddedJson.pattern/label config.

/** @param {any} obj @param {string} path */
function getPath(obj, path) {
  if (!path) return obj;
  return path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), obj);
}

/**
 * @param {string} url
 * @param {{allowedHosts?: string[], hostPattern?: string}} config Either a
 *   static allowlist (allowedHosts) or a per-tenant hostname regex
 *   (hostPattern, e.g. "^[a-z0-9][a-z0-9-]*\\.recruitee\\.com$" — mirrors
 *   recruitee.mjs's RECRUITEE_HOST_RE). Recipe must set exactly one.
 */
/** Non-throwing predicate version of assertAllowedHost's host/path/https
 *  check — used by directUrlFields to skip (not error on) an invalid
 *  candidate while trying the next field, mirroring comeet.mjs's
 *  isComeetApiUrl() gate ahead of the throwing assertComeetUrl(). */
function isAllowedHost(url, config) {
  try {
    assertAllowedHost(url, config);
    return true;
  } catch {
    return false;
  }
}

function assertAllowedHost(url, config) {
  const shown = config.redactQueryParams ? redactUrl(url, config.redactQueryParams) : url;
  const prefix = config.errorPrefix || 'json_api';
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${prefix}: invalid URL: ${shown}`);
  }
  if (parsed.protocol !== 'https:') throw new Error(`${prefix}: URL must use HTTPS: ${shown}`);
  if (config.hostPattern) {
    if (!new RegExp(config.hostPattern).test(parsed.hostname)) {
      throw new Error(`${prefix}: untrusted hostname "${parsed.hostname}" — must match ${config.hostPattern}`);
    }
  } else {
    const allowedHosts = config.allowedHosts || [];
    if (!allowedHosts.includes(parsed.hostname)) {
      throw new Error(`${prefix}: untrusted hostname "${parsed.hostname}" — must be one of: ${allowedHosts.join(', ')}`);
    }
  }
  // requiredPathPrefix: the endpoint must also live under a fixed path prefix
  // (comeet.mjs-style: a single fixed host, www.comeet.co, serves many
  // unrelated paths — the /careers-api/ prefix is the real trust boundary,
  // not just the hostname).
  if (config.requiredPathPrefix && !parsed.pathname.startsWith(config.requiredPathPrefix)) {
    throw new Error(`${prefix}: URL path must be the ${config.requiredPathPrefix} endpoint: ${shown}`);
  }
  return url;
}

/** Redact one or more query-param values (e.g. a per-tenant API token) from a
 *  URL before it's logged or thrown in an error — comeet.mjs's redactToken().
 *  Best-effort: falls back to a regex strip when the value isn't a valid URL. */
export function redactUrl(url, paramNames) {
  try {
    const parsed = new URL(url);
    for (const name of paramNames) {
      if (parsed.searchParams.has(name)) parsed.searchParams.set(name, 'REDACTED');
    }
    return parsed.href;
  } catch {
    if (typeof url !== 'string') return url;
    let out = url;
    for (const name of paramNames) {
      out = out.replace(new RegExp(`([?&]${name}=)[^&#]*`, 'gi'), '$1REDACTED');
    }
    return out;
  }
}

/**
 * Derive the API URL for an entry from the recipe's urlPattern, or use
 * entry.api verbatim (host-checked) when set — mirrors every legacy
 * provider's `api:` override precedence.
 * @param {{api?: string, careers_url?: string}} entry
 * @param {{allowedHosts?: string[], hostPattern?: string, urlPattern: {regex: string, template: string}}} config
 */
export function resolveApiUrl(entry, config) {
  // fixedUrl: board-wide aggregator feeds (remotive.mjs/jobicy.mjs-style) hit
  // one literal URL regardless of entry — no per-tenant derivation at all.
  if (config.fixedUrl) return config.fixedUrl;
  // directUrlField: the entry's own field (e.g. "careers_url") IS the API URL
  // verbatim — no urlPattern template derivation, no entry.api override
  // (solidjobs.mjs-style: the configured URL already points straight at the
  // provider's public API). Missing/empty field is distinguished from a
  // urlPattern-derivation miss by fetchJsonApi() below (a named "<field>
  // required" error, not the generic "cannot derive API URL").
  if (config.directUrlField) return entry[config.directUrlField] || null;
  // directUrlFields: try each entry field in order, first non-empty wins,
  // returned verbatim — no urlPattern regex extraction (comeet.mjs-style: the
  // full API URL, including a per-tenant token query param, must already be
  // pasted into `api:` or `careers_url`; neither is derivable from a slug).
  if (config.directUrlFields) {
    for (const field of config.directUrlFields) {
      const raw = entry[field];
      if (typeof raw === 'string' && raw && isAllowedHost(raw, config)) return raw;
    }
    return null;
  }
  // applyUrlPatternToApi: run BOTH entry.api and entry.careers_url through the
  // same urlPattern regex/template instead of using entry.api verbatim
  // (mirrors breezy.mjs's resolveOrigin(), which normalizes an explicit
  // api: URL to the tenant origin + /json exactly like a careers_url).
  if (config.applyUrlPatternToApi) {
    for (const raw of [entry.api, entry.careers_url]) {
      if (typeof raw !== 'string' || !raw) continue;
      const match = raw.match(new RegExp(config.urlPattern.regex));
      if (!match) continue;
      return config.urlPattern.template.replace(/\{(\d+)\}/g, (_, i) => match[Number(i)] || '');
    }
    return null;
  }
  if (entry.api) {
    assertAllowedHost(entry.api, config);
    return entry.api;
  }
  const url = typeof entry.careers_url === 'string' ? entry.careers_url : '';
  const match = url.match(new RegExp(config.urlPattern.regex));
  if (!match) return null;
  const resolved = config.urlPattern.template.replace(/\{(\d+)\}/g, (_, i) => match[Number(i)] || '');
  return resolved;
}

// Same predicate greenhouse.mjs used for "location string carries a work
// model but no geography at all" — the only built-in trigger test today.
// Kept as a name->fn table so a future family variant can register another
// test without becoming provider-specific code.
const WORK_MODEL = /^(?:hybrid|in[-\s]?office|on[-\s]?site|distributed|remote|flexible)$/i;
export function isWorkModelOnly(name) {
  if (typeof name !== 'string') return false;
  const parts = name.split(';').map(s => s.trim()).filter(Boolean);
  return parts.length > 0 && parts.every(p => WORK_MODEL.test(p));
}
const TRIGGER_TESTS = { workModelOnly: isWorkModelOnly };

/** Strips query params whose key starts with `prefix` (case-insensitive) from a
 *  parsed URL, in place — yourator.mjs-style ad-attribution stripping
 *  (`utm_source`/`utm_medium`/... dropped so the same posting reached through
 *  the employer's own ATS dedupes to the same key; any other param survives). */
function stripQueryParamPrefix(parsedUrl, prefix) {
  const lower = prefix.toLowerCase();
  for (const key of [...parsedUrl.searchParams.keys()]) {
    if (key.toLowerCase().startsWith(lower)) parsedUrl.searchParams.delete(key);
  }
}

/** Resolve a job's URL from a fallback chain of JSON paths, first-valid-wins.
 *  When `httpsOnly`, a candidate is valid only if it parses as an https: URL;
 *  when `hostPattern` is set, a candidate is additionally valid only if its
 *  hostname matches (implies URL-parsing, same as httpsOnly). When
 *  `stripPrefix` is set, matching query params are removed from whichever
 *  candidate is returned (implies URL-parsing too). Otherwise any non-empty
 *  string is valid. No match anywhere → "".
 *
 *  Each chain entry may be a plain JSON path (string), or an object carrying
 *  its own per-candidate options that override the chain-wide defaults above
 *  — a chain like yourator.mjs's needs different rules per candidate (an
 *  external ATS URL accepted from any https origin vs. the board's own page,
 *  pinned to one host): `{path, httpsOnly?, hostPattern?, stripQueryParamPrefix?,
 *  rootRelativeOrigin?, template?}`. `template` builds the URL from a template +
 *  the field value instead of reading a direct URL field (tencent.mjs-style:
 *  `p.PostURL || (p.PostId ? '.../jobdesc.html?postId=' + p.PostId : '')`).
 *  `rootRelativeOrigin` treats the field as a site-root-relative path resolved
 *  against that fixed origin, rejecting protocol-relative (`//host/...`) and
 *  backslash (`/\host/...`) escapes and any path not starting with `/` before
 *  resolution — a board's own posting-page fallback, not a full URL field. */
function resolveUrlFromChain(job, chain, httpsOnly, hostPattern, stripPrefix) {
  for (const entry of chain) {
    const isOpts = typeof entry === 'object' && entry !== null;
    const path = isOpts ? entry.path : entry;
    const entryHttpsOnly = isOpts && entry.httpsOnly !== undefined ? entry.httpsOnly : httpsOnly;
    const entryHostPattern = isOpts && entry.hostPattern !== undefined ? entry.hostPattern : hostPattern;
    const entryStripPrefix = isOpts && entry.stripQueryParamPrefix !== undefined ? entry.stripQueryParamPrefix : stripPrefix;

    let raw = getPath(job, path);
    if (isOpts && entry.template) {
      raw = (raw === undefined || raw === null || raw === '') ? '' : entry.template.replace('{value}', String(raw));
    }
    if (typeof raw !== 'string') continue;
    raw = raw.trim();
    if (!raw) continue;

    if (isOpts && entry.rootRelativeOrigin) {
      if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) continue;
      try {
        const parsed = new URL(raw, entry.rootRelativeOrigin);
        if (entryHostPattern && !new RegExp(entryHostPattern).test(parsed.hostname)) continue;
        return parsed.href;
      } catch {
        continue;
      }
    }

    if (!entryHttpsOnly && !entryHostPattern && !entryStripPrefix) return raw;
    try {
      const parsed = new URL(raw);
      if ((entryHttpsOnly || entryStripPrefix) && parsed.protocol !== 'https:') continue;
      if (entryHostPattern && !new RegExp(entryHostPattern).test(parsed.hostname)) continue;
      if (entryStripPrefix) stripQueryParamPrefix(parsed, entryStripPrefix);
      return parsed.href;
    } catch {
      // malformed → try next candidate
    }
  }
  return '';
}

/** Assemble a location string from an ordered list of {path, literal?} parts —
 *  see locationFallbackParts doc above. */
function assembleLocationParts(job, parts, separator) {
  const out = [];
  for (const part of parts || []) {
    const val = getPath(job, part.path);
    if (!val) continue;
    out.push(part.literal ?? val);
  }
  return out.join(separator ?? ', ');
}

/** Derives a company name from a URL path segment (landingjobs.mjs-style: the
 *  employer slug appears only in the posting URL, e.g. `/at/<slug>/<job>`,
 *  never as its own field). Returns '' when the URL doesn't match the
 *  `{afterSegment}/<slug>/...` shape. Humanizes hyphens/underscores → spaces,
 *  title-cases each word, when `humanize` is set. */
function companyFromUrlPathSegment(url, opts) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return '';
  }
  const segs = parsed.pathname.split('/').filter(Boolean);
  const idx = segs.indexOf(opts.afterSegment);
  const slug = idx >= 0 ? segs[idx + 1] : undefined;
  if (!slug) return '';
  return opts.humanize
    ? slug.replace(/[-_]+/g, ' ').trim().replace(/\b\w/g, (c) => c.toUpperCase())
    : slug;
}

/** Conditionally append a literal (e.g. "Remote") to a resolved location string
 *  when a boolean JSON path is truthy — unless the location already mentions
 *  it (case-insensitive substring test via `skipIfRegex`). Mirrors
 *  breezy.mjs/comeet.mjs's "append Remote unless already present" logic. */
function applyRemoteAppend(location, job, config) {
  const { flagPath, flagPaths, flagEquals, literal, skipIfRegex } = config.remoteAppend || {};
  // flagPaths + flagEquals: OR across multiple JSON paths, each tested for
  // equality against a literal value rather than raw truthiness
  // (4dayweek.mjs-style: `work_arrangement === 'remote'` checked at both the
  // job root and the first location entry — distinct from the single-path
  // boolean-flag case below, which every prior recipe used).
  if (flagPaths) {
    const hit = flagPaths.some((p) => getPath(job, p) === flagEquals);
    if (!hit) return location;
  } else {
    if (!flagPath || !getPath(job, flagPath)) return location;
  }
  if (skipIfRegex && new RegExp(skipIfRegex, 'i').test(location)) return location;
  return location ? `${location}, ${literal}` : literal;
}

/** Apply a multi-value field-driven location marker — see locationValueMarker
 *  doc above. Generalizes applyRemoteAppend past a single boolean flag to an
 *  arbitrary string field with per-value append/replace-if-empty cases. */
function applyLocationValueMarker(location, job, config) {
  const { fieldPath, cases } = config.locationValueMarker || {};
  if (!fieldPath || !Array.isArray(cases)) return location;
  const raw = getPath(job, fieldPath);
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!value) return location;
  for (const c of cases) {
    if (typeof c.equals !== 'string' || c.equals.trim().toLowerCase() !== value) continue;
    if (c.mode === 'append') {
      if (c.skipIfRegex && new RegExp(c.skipIfRegex, 'i').test(location)) return location;
      return [location, c.literal].filter(Boolean).join(c.separator ?? ', ');
    }
    if (c.mode === 'replaceIfEmpty') return location || c.literal;
    return location;
  }
  return location;
}

/** Merge a primary string with an array of extra strings, deduped case-insensitively, '; '-joined. */
function mergeLocationList(primary, extra) {
  const list = Array.isArray(extra) ? extra.filter(l => typeof l === 'string' && l.trim()).map(l => l.trim()) : [];
  const merged = [];
  for (const l of [primary, ...list]) {
    if (l && !merged.some(m => m.toLowerCase() === l.toLowerCase())) merged.push(l);
  }
  return merged.join('; ');
}

/** Derive a secondary enrichment URL by replacing the API URL's trailing
 *  `/{replaceSegment}` (e.g. `/jobs`) with `urlSuffix` (e.g. `/offices`).
 *  Only matches when the URL ends EXACTLY in that segment (mirrors
 *  greenhouse.mjs's officesUrlFor(), which declines to guess at a
 *  single-job detail URL like `.../jobs/123`). Generic across families —
 *  the segment name to replace is a recipe value, not hardcoded here. */
export function enrichmentUrlFor(apiUrl, config) {
  const { urlSuffix, replaceSegment } = config.secondaryEnrichment || {};
  if (!urlSuffix || !replaceSegment) return null;
  const escaped = replaceSegment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = apiUrl.match(new RegExp(`^(.+)/${escaped}(?:[?#].*)?$`));
  return m ? `${m[1]}${urlSuffix}` : null;
}

/** Walk a nested tree (offices -> children[] recursively, each with a leaf
 *  list under childListPath -> leafListPath) building leafId -> Set(nodeName).
 *  Generalizes greenhouse.mjs's buildOfficeMap(). */
export function buildEnrichmentMap(json, config) {
  const { walkArrayPath, childListPath, leafListPath, leafIdField, nodeNameField, childrenField } = config.secondaryEnrichment;
  const map = new Map();
  const walk = (nodes) => {
    if (!Array.isArray(nodes)) return;
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      const name = typeof node[nodeNameField] === 'string' ? node[nodeNameField].trim() : '';
      if (name) {
        for (const child of Array.isArray(node[childListPath]) ? node[childListPath] : []) {
          for (const leaf of Array.isArray(child?.[leafListPath]) ? child[leafListPath] : []) {
            if (!leaf || leaf[leafIdField] == null) continue;
            const id = leaf[leafIdField];
            if (!map.has(id)) map.set(id, new Set());
            map.get(id).add(name);
          }
        }
      }
      if (childrenField) walk(node[childrenField]);
    }
  };
  walk(getPath(json, walkArrayPath));
  return map;
}

/** Resolve the page cap: a positive integer `maxPagesField` entry override, capped. */
function resolveMaxPages(entry, p) {
  const field = p.maxPagesField;
  const v = field ? entry?.[field] : undefined;
  if (Number.isInteger(v) && v > 0) return Math.min(v, p.maxPagesCap ?? 50);
  return p.maxPagesDefault ?? 3;
}

/** Builds one page's URL; null parts (first page under omitParamOnFirstPage) fetch apiUrl bare. */
function pageUrl(apiUrl, p, page, isFirstPage, startPage, entry) {
  if (isFirstPage && p.omitParamOnFirstPage) return apiUrl;

  // jsonQueryParam: a GET board whose search criteria is JSON, serialized
  // into ONE query param value (beesite.mjs-style: `?data=<url-encoded
  // JSON>`) rather than flat key=value pairs. Reuses the exact bodyTemplate
  // substitution pipeline POST boards already use (entryPath nodes,
  // {page}/{perPage}/{offset} placeholders) — a transport switch, not new
  // semantics: the built object is JSON.stringify'd and percent-encoded into
  // one param instead of becoming the request body. Mutually exclusive with
  // every other pageUrl option below (a recipe sets this OR the flat-params
  // path, never both).
  if (p.jsonQueryParam && p.bodyTemplate) {
    const built = substituteBodyTemplate(p.bodyTemplate, {
      page, perPage: p.perPage, startPage, offsetBase: p.offsetBase || 0, entry, keyword: undefined,
    });
    return `${apiUrl}?${p.jsonQueryParam}=${encodeURIComponent(JSON.stringify(built))}`;
  }

  const perPagePart = p.perPageParam ? [`${p.perPageParam}=${p.perPage}`] : [];
  // entryParamsPath: pass an entire per-entry config block through as query
  // params verbatim (amazon.mjs-style: entry.amazon.* → base_query/loc_query/
  // category/... passed straight through). config.pagination.extraParams
  // supplies the DEFAULT value for any key the entry block doesn't set
  // (amazon's base_query/loc_query/sort always-present defaults); an
  // entry-block key of the same name overrides the default. Array values use
  // the `key[]=v1&key[]=v2` bracket form (amazon.jobs silently ignores a bare
  // `key=v` array filter). Absent entryParamsPath, `merged` is exactly
  // `extraParams` and every existing recipe's output is unchanged.
  const entryBlock = (p.entryParamsPath && (() => {
    const b = getPath(entry, p.entryParamsPath);
    return b && typeof b === 'object' ? b : null;
  })()) || null;
  const merged = { ...(p.extraParams || {}), ...(entryBlock || {}) };
  const extraParts = Object.entries(merged)
    .filter(([, v]) => v != null)
    .flatMap(([k, v]) => {
      if (Array.isArray(v)) {
        const name = k.endsWith('[]') ? k : `${k}[]`;
        return v.map((item) => `${name}=${encodeURIComponent(String(item))}`);
      }
      // Static extraParams values keep the pre-existing unencoded literal
      // serialization (byte-identical regression for every recipe written
      // before entryParamsPath existed); a value that came from the
      // entry block is encoded, since it's free-form per-tenant config
      // (amazon.mjs-style loc_query: "Berlin, Germany").
      return [`${k}=${entryBlock && k in entryBlock ? encodeURIComponent(String(v)) : v}`];
    });
  // extraParamsPosition: 'before' puts extraParams ahead of perPageParam
  // (flowxtra.mjs-style: ?status=Live&per_page=N&page=N) — default 'after'
  // preserves every prior recipe's order (perPageParam, then extraParams).
  const parts = p.extraParamsPosition === 'before' ? [...extraParts, ...perPagePart] : [...perPagePart, ...extraParts];
  // offsetParam: some GET boards paginate by a 0-based ROW offset
  // (smartrecruiters.mjs-style: `offset=(page-1)*limit`) rather than a raw
  // page index — pageParam sends the engine's own page counter verbatim, so
  // an offset-paginated board needs the counter converted first. Distinct
  // param name from pageParam (never both) so a recipe can't accidentally
  // send the same value under two names. Absent, behavior is unchanged
  // (pageParam sends the raw page counter, as before this option existed).
  // offsetBase: constant added after the offset math (beesite.mjs-style
  // FirstItem is 1-based: offset 0/100/200/... shifted to 1/101/201/...).
  // Absent (0), behavior is unchanged.
  if (p.offsetParam) parts.push(`${p.offsetParam}=${(page - startPage) * p.perPage + (p.offsetBase || 0)}`);
  else parts.push(`${p.pageParam || 'page'}=${page}`);
  return `${apiUrl}?${parts.join('&')}`;
}

/**
 * Merges opt-in recipe transport config (config.headers/config.timeoutMs) into
 * one fetch call's options. `extra.headers` (contract-required headers a
 * strategy already sends — content-type, csrf) wins over config.headers on a
 * key clash, so a recipe can't silently break a strategy's own protocol.
 * redirect:'error' is always the default and the only override point is an
 * explicit extra.redirect (no call site passes one — the SSRF guard stays
 * mandatory). Omitting both config.headers and config.timeoutMs produces
 * byte-identical options to before this capability existed.
 */
function httpOpts(config, extra = {}) {
  const { headers: extraHeaders, ...rest } = extra;
  const headers = { ...(config.headers || {}), ...(extraHeaders || {}) };
  const opts = { redirect: 'error', ...rest };
  if (Object.keys(headers).length) opts.headers = headers;
  if (config.timeoutMs) opts.timeoutMs = config.timeoutMs;
  return opts;
}

/** Fetches one page's raw payload — either JSON directly, or JSON embedded in HTML. */
async function fetchPageJson(url, ctx, config, entryName, page) {
  if (config.htmlEmbeddedJson) return fetchEmbeddedJson(url, ctx, config, entryName);
  return ctx.fetchJson(url, httpOpts(config));
}

/** Page-number pagination loop — fetches until a short/empty page or the cap. */
async function fetchPaginatedShortPage(apiUrl, entry, ctx, config) {
  const p = config.pagination;
  const maxPages = resolveMaxPages(entry, p);
  const ctxMaxPages = Number(ctx?.maxPages);
  const pageCap = Math.min(maxPages, ctxMaxPages > 0 ? ctxMaxPages : Infinity);
  const startPage = p.startPage ?? 1;
  const out = [];
  // dedupStop: stop paging once a page contributes zero new rows (keyed by
  // output url) — a safety net against a board that ignores the offset/page
  // param and just re-serves the same slice forever (amazon.mjs/beesite.mjs-
  // style `fresh === 0` guard). Off by default: shortPage never deduped
  // across pages before this option existed, and every prior recipe's output
  // is unchanged (still one entry per raw row, duplicates included).
  const seen = p.dedupStop ? new Set() : null;

  for (let page = startPage; page < startPage + pageCap; page++) {
    const url = pageUrl(apiUrl, p, page, page === startPage, startPage, entry);
    const json = await fetchPageJson(url, ctx, config, entry.name, page);

    const list = config.arrayPath ? getPath(json, config.arrayPath) : json;
    if (config.requireArrayShape && !Array.isArray(list)) {
      const label = config.arrayPath ? `{ ${config.arrayPath}: [...] }` : 'a JSON array';
      const got = config.arrayPath
        ? `got keys: [${json ? Object.keys(json).join(', ') : 'null'}]`
        : `got ${json === null ? 'null' : typeof json}`;
      throw new Error(`${config.errorPrefix || 'json_api'}: unexpected API response on page ${page} — expected ${label}, ${got}`);
    }

    const mapped = mapJobs(json, entry, config);
    if (seen) {
      let fresh = 0;
      for (const job of mapped) {
        if (seen.has(job.url)) continue;
        seen.add(job.url);
        fresh++;
        out.push(job);
      }
      if (fresh === 0 && Array.isArray(list) && list.length > 0) break;
    } else {
      out.push(...mapped);
    }
    if (!Array.isArray(list) || list.length < p.perPage) break;
    if (p.stopOnFalsyPath && !getPath(json, p.stopOnFalsyPath)) break;
    if (p.interPageDelayMs && page < startPage + pageCap - 1) await sleep(p.interPageDelayMs, ctx);
  }
  return out;
}

/**
 * knownTotal pagination (join.mjs-style): the first page's own payload reports
 * the true page count at `pageCountPath`. Fetches exactly
 * min(reportedTotal, entry/default cap, ctx.maxPages) pages — never stops early
 * on page-length, since the true count is already known. Warns (doesn't throw)
 * when the cap — not ctx.maxPages, which is an intentional caller-side limit,
 * e.g. a liveness probe — truncated a board that has more pages available.
 */
function assertKnownTotalPageShape(json, config, page) {
  if (!config.requireArrayShape) return;
  const list = config.arrayPath ? getPath(json, config.arrayPath) : json;
  if (Array.isArray(list)) return;
  const label = config.arrayPath ? `{ ${config.arrayPath}: [...] }` : 'a JSON array';
  const got = config.arrayPath
    ? `got keys: [${json ? Object.keys(json).join(', ') : 'null'}]`
    : `got ${json === null ? 'null' : typeof json}`;
  throw new Error(`${config.errorPrefix || 'json_api'}: unexpected API response on page ${page} — expected ${label}, ${got}`);
}

async function fetchPaginatedKnownTotal(apiUrl, entry, ctx, config) {
  const p = config.pagination;
  const startPage = p.startPage ?? 1;
  const out = [];
  const prefix = config.errorPrefix || 'json_api';

  const firstUrl = pageUrl(apiUrl, p, startPage, true, startPage, entry);
  const firstJson = await fetchPageJson(firstUrl, ctx, config, entry.name, startPage);
  assertKnownTotalPageShape(firstJson, config, startPage);
  out.push(...mapJobs(firstJson, entry, config));

  const reportedTotal = Number(getPath(firstJson, p.pageCountPath)) || 0;
  const maxPages = resolveMaxPages(entry, p);
  const ctxMaxPages = Number(ctx?.maxPages);
  const ctxCap = ctxMaxPages > 0 ? ctxMaxPages : Infinity;
  const pageCount = Math.min(reportedTotal || startPage, startPage - 1 + maxPages, ctxCap);

  for (let page = startPage + 1; page <= pageCount; page++) {
    const url = pageUrl(apiUrl, p, page, false, startPage, entry);
    const json = await fetchPageJson(url, ctx, config, entry.name, page);
    assertKnownTotalPageShape(json, config, page);
    out.push(...mapJobs(json, entry, config));
  }

  if (pageCount === startPage - 1 + maxPages && reportedTotal > pageCount && ctxCap === Infinity) {
    console.error(`⚠️  ${prefix}: ${entry.name} truncated at max_pages=${maxPages} of ${reportedTotal} reported pages — raise max_pages on this entry for more`);
  }
  return out;
}

/**
 * keywordPaged pagination (tencent.mjs-style): an outer loop over one or more
 * "keywords" (each queried as a fully separate paginated fetch, results
 * deduped by URL across keywords — an empty keywords list on the entry
 * falls back to config.pagination.defaultKeywords, e.g. [''] for "the whole
 * board"), each page built from a literal querystring (config.pagination.
 * keywordParam/pageParam/perPageParam/perPage/extraParams, plus an optional
 * per-request config.pagination.timestampParam set to Date.now()). Stops a
 * keyword's inner loop on an empty page or once page*perPage reaches the
 * response's own reported total (config.pagination.totalPath).
 *
 * partialFailureTolerance (config.pagination.partialFailureTolerance: true):
 * a request failure after at least one prior successful request in this
 * fetch() call returns whatever was collected so far instead of throwing —
 * a dead board still fails outright (nothing succeeded yet), but a
 * mid-pagination network blip doesn't discard already-collected jobs. Mirrors
 * the `succeededOnce` idiom shared by several legacy providers (tencent,
 * meituan, and others) verbatim.
 *
 * POST + JSON body (config.pagination.method: "POST", config.pagination.bodyTemplate):
 * some boards (meituan.mjs) take the query as a POST body instead of a
 * querystring, with page number nested inside an object (e.g.
 * {"page":{"pageNo":N,"pageSize":100},"keywords":"..."}). bodyTemplate is a
 * plain JSON object recipe value; the placeholder strings "{page}",
 * "{perPage}" and "{keyword}" are substituted (recursively, at any nesting
 * depth) with the current page number, config.pagination.perPage, and the
 * current keyword — declarative data, not code.
 *
 * config.pagination.startPage (default 1): the first page number sent to the
 * board and the base every {offset}/total-math calculation is relative to —
 * set to 0 for a 0-based POST board (tkms.mjs-style: `"page":0`). Same option
 * as shortPage/knownTotal already support; keywordPaged just lacked it.
 *
 * config.pagination.contentType (default "application/json", POST only):
 * overrides the request's content-type header — some boards require a
 * non-standard value as part of the request contract, not just a hint
 * (nofluffjobs.mjs-style: "application/infiniteSearch+json"; a wrong value
 * gets a different/broken response, not just a warning).
 *
 * config.pagination.stopOnFalsyPath (POST or GET): after mapping a page's
 * rows, stop this keyword's loop if the named JSON path on that page's raw
 * response is falsy (tkms.mjs-style: `"nextPage":null` on the last page).
 * Checked AFTER the page's own rows are collected, so the last real page is
 * never dropped — same semantics and same option name as shortPage's
 * identical stopOnFalsyPath, just wired into keywordPaged too.
 *
 * emptyRetries/retryBackoffMs (config.pagination.emptyRetries > 0): some
 * boards sporadically answer a mid-pagination request with an empty page
 * that isn't really the end (rate-limiting) — retry the *same* page up to
 * emptyRetries times, backing off retryBackoffMs*attempt between tries,
 * before accepting the page as genuinely exhausted (meituan.mjs's
 * EMPTY_RETRIES idiom). Without this set, an empty page ends the keyword's
 * loop on the first try, same as before.
 *
 * config.pagination.pageQueryParam (POST only): some boards carry the page
 * number in the URL's query string even though the request is a POST with a
 * body (nofluffjobs.mjs-style: `POST .../search/posting?pageTo=N` with a
 * static search-DSL body). Appended alongside config.pagination.extraParams
 * (the same static-query-param mechanism GET already has) so a POST request
 * can carry both a page param and literal query params without a second
 * config surface. Without pageQueryParam set, a POST request's URL is
 * unchanged (bare apiUrl), same as before this option existed.
 *
 * config.pagination.totalPagesPath (POST or GET): stop this keyword's loop
 * once the reported total PAGE count (not item count — see totalPath above)
 * is reached. Distinct from totalPath: totalPath's stop math multiplies by
 * perPage because it counts items; totalPagesPath compares the 1-based page
 * count directly (nofluffjobs.mjs-style: `{"totalPages": N}` on every
 * response). Checked after collecting the page's rows, same placement as
 * stopOnFalsyPath/totalPath, so the last real page is never dropped.
 */
function substituteBodyTemplate(node, vars) {
  if (typeof node === 'string') {
    if (node === '{page}') return vars.page;
    if (node === '{perPage}') return vars.perPage;
    if (node === '{keyword}') return vars.keyword;
    // {offset}: 0-based row offset for boards paginating by "from"/"skip"
    // rather than a page number (phenom.mjs-style: from = page * PAGE_SIZE,
    // where the engine's own `page` counter here is 1-based by default).
    // Relative to startPage (default 1) so a 0-based-page recipe (startPage:0)
    // still gets offset 0 on its first page instead of going negative.
    if (node === '{offset}') return (vars.page - vars.startPage) * vars.perPage + (vars.offsetBase || 0);
    return node;
  }
  if (Array.isArray(node)) return node.map(v => substituteBodyTemplate(v, vars));
  if (node && typeof node === 'object') {
    // entryPath placeholder: { entryPath: "phenom.lang", default: "en_global" }
    // — a per-entry config value (getPath'd off the portal entry, not the job
    // payload), substituted verbatim, falling back to `default` (any JSON
    // value — string/number/object/array, preserved as-is) when the path is
    // missing/null/undefined. Exactly one recognized shape, no expressions,
    // no eval — not a DSL (phenom.mjs/glints.mjs-style per-tenant lang/
    // country/selectedFields/searchKeywords values, each with a documented
    // default). Recognized only when `entryPath` is the sole non-`default`
    // key, so an ordinary bodyTemplate object field literally named
    // "entryPath" (none exist today) is never misread as this placeholder.
    if (typeof node.entryPath === 'string' && Object.keys(node).every((k) => k === 'entryPath' || k === 'default')) {
      const v = getPath(vars.entry, node.entryPath);
      return v === undefined || v === null ? node.default : v;
    }
    const out = {};
    for (const [k, v] of Object.entries(node)) out[k] = substituteBodyTemplate(v, vars);
    return out;
  }
  return node;
}

async function fetchPaginatedKeywordPaged(apiUrl, entry, ctx, config) {
  const p = config.pagination;
  const keywordsField = p.keywordsField || 'keywords';
  // getPath (not a bare entry[field] lookup) so a recipe can point at a
  // nested config block (arbeitsagentur.mjs-style: "arbeitsagentur.keywords")
  // instead of requiring every recipe's keywords at the entry's top level.
  // Top-level field names (the only kind used before this) have no dots, so
  // this is behavior-identical for every existing recipe.
  const entryKeywords = getPath(entry, keywordsField);
  const keywords = Array.isArray(entryKeywords) && entryKeywords.length
    ? entryKeywords
    : (p.defaultKeywords || ['']);
  const maxPages = resolveMaxPages(entry, p);
  const ctxMaxPages = Number(ctx?.maxPages);
  const pageCap = Math.min(maxPages, ctxMaxPages > 0 ? ctxMaxPages : Infinity);
  const emptyRetries = Number(p.emptyRetries) > 0 ? Number(p.emptyRetries) : 0;
  // csrfCookieHeader: mint one random token per fetch() call, sent as both a
  // Cookie and a matching header (alibaba.mjs-style double-submit CSRF —
  // stateless, no real session, just a client/server round-trip match).
  const csrfToken = p.csrfCookieHeader ? randomUUID() : null;
  const csrfHeaders = csrfToken
    ? { cookie: `${p.csrfCookieHeader.cookieName}=${csrfToken}`, [p.csrfCookieHeader.headerName]: csrfToken }
    : {};

  /** @type {Map<string, any>} */
  const seen = new Map();
  let firstRequest = true;
  let succeededOnce = false;

  const startPage = p.startPage ?? 1;

  for (const keyword of keywords) {
    let total = 0;

    for (let page = startPage; page < startPage + pageCap; page++) {
      /** @type {any[]|null} */
      let mapped = null;
      /** @type {any} last successful page's raw payload, for stopOnFalsyPath */
      let lastJson;

      for (let attempt = 0; attempt <= emptyRetries; attempt++) {
        if (firstRequest) firstRequest = false;
        else if (p.retryBackoffMs && attempt > 0) await sleep(p.retryBackoffMs * attempt, ctx);
        else if (p.interPageDelayMs) await sleep(p.interPageDelayMs, ctx);

        let json;
        try {
          if (p.method === 'POST') {
            // pageQueryParam: some POST-paginated boards carry the page number
            // in the URL's query string rather than the body (nofluffjobs.mjs-
            // style: POST body is a static search DSL, but `?pageTo=N` on the
            // URL drives pagination). extraParams (the same static-query-param
            // mechanism GET already uses) rides along unchanged so per-request
            // literal query params don't need a second config surface.
            const queryParts = [];
            if (p.pageQueryParam) queryParts.push(`${p.pageQueryParam}=${page}`);
            for (const [k, v] of Object.entries(p.extraParams || {})) queryParts.push(`${k}=${encodeURIComponent(v)}`);
            const postUrl = queryParts.length ? `${apiUrl}?${queryParts.join('&')}` : apiUrl;
            const body = JSON.stringify(substituteBodyTemplate(p.bodyTemplate, { page, perPage: p.perPage, keyword, startPage, entry }));
            json = await ctx.fetchJson(postUrl, httpOpts(config, {
              method: 'POST',
              headers: { 'content-type': (p.contentType || 'application/json'), ...csrfHeaders },
              body,
            }));
          } else {
            const parts = [];
            if (p.timestampParam) parts.push(`${p.timestampParam}=${Date.now()}`);
            parts.push(`${p.keywordParam || 'keyword'}=${encodeURIComponent(keyword)}`);
            parts.push(`${p.pageParam || 'page'}=${page}`);
            if (p.perPageParam) parts.push(`${p.perPageParam}=${p.perPage}`);
            for (const [k, v] of Object.entries(p.extraParams || {})) parts.push(`${k}=${encodeURIComponent(v)}`);
            const url = `${apiUrl}?${parts.join('&')}`;
            json = await ctx.fetchJson(url, httpOpts(config, { headers: csrfHeaders }));
          }
          // inBandErrorField: some boards report failures with HTTP 200 (a
          // JSON body carrying e.g. success:false) — surface it as a real
          // error so a dead board doesn't read as an empty-but-alive one
          // (alibaba.mjs-style).
          if (p.inBandErrorField && getPath(json, p.inBandErrorField) === false) {
            const msg = (p.inBandErrorMessagePaths || [])
              .map((path) => getPath(json, path))
              .find((v) => v !== undefined && v !== null) || 'success=false';
            throw new Error(`API error: ${msg}`);
          }
        } catch (err) {
          if (!p.partialFailureTolerance || !succeededOnce) throw err;
          console.error(`⚠️  ${config.errorPrefix || 'json_api'}: ${entry.name} keyword "${keyword}" page ${page} failed (${err instanceof Error ? err.message : String(err)}) — keeping the ${seen.size} jobs collected so far`);
          return [...seen.values()];
        }
        succeededOnce = true;
        lastJson = json;

        if (p.totalPath) total = Number(getPath(json, p.totalPath)) || total;
        const pageMapped = mapJobs(json, entry, config);
        if (pageMapped.length > 0) { mapped = pageMapped; break; }
        if (total && (page - startPage) * p.perPage >= total) break; // legitimately past the end
      }

      if (!mapped) break;
      for (const job of mapped) if (!seen.has(job.url)) seen.set(job.url, job);
      if (total && (page - startPage + 1) * p.perPage >= total) break;
      // totalPagesPath: distinct from totalPath — some boards report a total
      // PAGE count on each response (nofluffjobs.mjs-style `totalPages`)
      // rather than a total ITEM count. Pointing totalPath at a page count
      // would multiply it by perPage and stop far too early/late (the same
      // pages-vs-items unit trap flagged for jibeapply); totalPagesPath
      // compares the 1-based page count directly, checked after collecting
      // this page's rows so the last real page is never dropped.
      if (p.totalPagesPath) {
        const totalPages = Number(getPath(lastJson, p.totalPagesPath)) || 0;
        if (totalPages && (page - startPage + 1) >= totalPages) break;
      }
      // stopOnFalsyPath: some boards signal "no more pages" via a response
      // field (tkms.mjs-style `nextPage: null`) rather than an empty page or
      // a known total — checked after collecting this page's rows, same as
      // shortPage's identical option, so the last real page is never dropped.
      if (p.stopOnFalsyPath && !getPath(lastJson, p.stopOnFalsyPath)) break;
    }
  }
  return [...seen.values()];
}

async function fetchPaginated(apiUrl, entry, ctx, config) {
  if (config.pagination.strategy === 'knownTotal') return fetchPaginatedKnownTotal(apiUrl, entry, ctx, config);
  if (config.pagination.strategy === 'keywordPaged') return fetchPaginatedKeywordPaged(apiUrl, entry, ctx, config);
  return fetchPaginatedShortPage(apiUrl, entry, ctx, config);
}

/**
 * htmlEmbeddedJson: some SSR'd (Next.js-style) careers pages serve their job
 * list as JSON embedded inside an HTML <script> tag rather than a dedicated
 * JSON endpoint (e.g. joinup.mjs's __NEXT_DATA__). Fetches HTML via
 * ctx.fetchText, extracts the first regex capture group, and JSON.parses it —
 * fails closed (throws) on a missing tag or unparseable payload, exactly like
 * the legacy hand-written scrapers (a missing/broken embed looks identical to
 * "scraper broke", never a silent empty board).
 * config.htmlEmbeddedJson: { pattern: string (regex source, one capture group) }
 */
async function fetchEmbeddedJson(url, ctx, config, entryName) {
  const prefix = config.errorPrefix || 'json_api';
  const label = config.htmlEmbeddedJson.label || 'embedded JSON';
  const html = await ctx.fetchText(url, httpOpts(config));
  const re = new RegExp(config.htmlEmbeddedJson.pattern);
  const m = typeof html === 'string' ? html.match(re) : null;
  if (!m) throw new Error(`${prefix}: ${entryName} page is missing ${label} (structure changed?)`);
  try {
    return JSON.parse(m[1]);
  } catch (err) {
    throw new Error(`${prefix}: ${entryName} failed to parse ${label} — ${err.message}`);
  }
}

/**
 * @param {{api?: string, careers_url?: string, name: string}} entry
 * @param {{fetchJson: (url: string, opts?: any) => Promise<any>, fetchText?: (url: string, opts?: any) => Promise<string>}} ctx
 * @param {{allowedHosts: string[], urlPattern: {regex: string, template: string}, arrayPath: string, fields: Record<string, string>, passthroughFields?: Record<string,string>, secondaryEnrichment?: object, htmlEmbeddedJson?: {pattern: string, missingMessage?: string}}} config
 */
export async function fetchJsonApi(entry, ctx, config) {
  const apiUrl = resolveApiUrl(entry, config);
  if (!apiUrl) {
    if (config.missingUrlMessage) throw new Error(`${config.errorPrefix || 'json_api'}: ${config.missingUrlMessage.replace('{name}', entry.name)}`);
    if (config.directUrlField) throw new Error(`${config.errorPrefix || 'json_api'}: ${config.directUrlField} required`);
    throw new Error(`json_api: cannot derive API URL for ${entry.name}`);
  }
  assertAllowedHost(apiUrl, config);

  if (config.pagination) return fetchPaginated(apiUrl, entry, ctx, config);

  const json = config.htmlEmbeddedJson
    ? await fetchEmbeddedJson(apiUrl, ctx, config, entry.name)
    : await ctx.fetchJson(apiUrl, httpOpts(config));
  // requireArrayShape: fail loud on a malformed board-wide feed response
  // instead of silently reporting zero jobs (mirrors remotive.mjs/jobicy.mjs
  // throwing before mapping when the expected array path is missing).
  if (config.requireArrayShape) {
    const list = config.arrayPath ? getPath(json, config.arrayPath) : json;
    if (!Array.isArray(list)) {
      // Root-array feeds (no arrayPath, e.g. remoteok.mjs/workingnomads.mjs)
      // report "got <typeof>" (null/object/string/...) — matches those
      // providers' original wording exactly, including "got null" (not
      // "got object") for a null response. Object-wrapped feeds (arrayPath
      // set, e.g. remotive.mjs/jobicy.mjs) report the received top-level
      // keys instead, which is more useful when the array field is just
      // missing/misnamed inside an otherwise-valid object.
      const label = config.arrayPath ? `{ ${config.arrayPath}: [...] }` : 'a JSON array';
      const got = config.arrayPath
        ? `got keys: [${json ? Object.keys(json).join(', ') : 'null'}]`
        : `got ${json === null ? 'null' : typeof json}`;
      throw new Error(`${config.errorPrefix || 'json_api'}: unexpected API response — expected ${label}, ${got}`);
    }
  }
  const mapped = mapJobs(json, entry, config);

  if (config.secondaryEnrichment) {
    const test = TRIGGER_TESTS[config.secondaryEnrichment.triggerFieldTest];
    const needsEnrichment = test && mapped.some(j => test(j.location));
    if (needsEnrichment) {
      const enrichUrl = enrichmentUrlFor(apiUrl, config);
      if (enrichUrl) {
        try {
          assertAllowedHost(enrichUrl, config);
          const enrichJson = await ctx.fetchJson(enrichUrl, httpOpts(config));
          const officeMap = buildEnrichmentMap(enrichJson, config);
          for (const j of mapped) {
            if (test(j.location)) {
              const extra = officeMap.get(j.__leafId);
              if (extra && extra.size > 0) j.location = [j.location, ...extra].join(' · ');
            }
          }
        } catch (err) {
          const cause = err instanceof Error ? err.message : String(err);
          console.error(`⚠️  json_api: ${entry.name} secondary enrichment failed — ${cause} (keeping unenriched locations)`);
        }
      }
    }
  }
  for (const j of mapped) delete j.__leafId;

  return mapped;
}

/**
 * Pure, synchronous job-list mapping — extracted from fetchJsonApi() so
 * providers with a synchronous legacy parse function (e.g. recruitee.mjs's
 * parseRecruiteeResponse) can reuse the exact same field-mapping logic
 * without going through the async fetch. Does NOT run secondaryEnrichment
 * (that requires a second network round-trip) — callers needing it must use
 * fetchJsonApi() directly.
 * @param {any} json Already-fetched response body (or the array itself).
 * @param {{name: string}} entry
 * @param {object} config
 */
export function mapJobs(json, entry, config) {
  const list = config.arrayPath ? getPath(json, config.arrayPath) : json;
  if (!Array.isArray(list)) return [];

  return list
    .map((job) => {
      // dropIf: drop the row outright when a JSON path equals a literal value
      // (4dayweek.mjs-style: `is_expired === true` is checked FIRST, before any
      // field mapping — distinct from titleRequired/requireUrl, which drop only
      // after failing to resolve a specific output field).
      if (config.dropIf && getPath(job, config.dropIf.path) === config.dropIf.equals) return null;
      // fields.urlTemplate: the feed carries no per-job URL at all (only an id
      // or slug), so the URL is built from a template + a field path instead
      // of read directly (joinup.mjs-style: "https://joinup.ch/job/{slug}").
      // A falsy/non-string field value drops the placeholder to '' rather than
      // throwing — the row is then dropped downstream by requireUrl, same as
      // any other unresolvable URL.
      let url = config.fields.urlTemplate
        ? (() => {
            let v = getPath(job, config.fields.url);
            if (typeof v === 'string') v = v.trim();
            if ((typeof v !== 'string' && typeof v !== 'number') || v === '') return '';
            // urlTemplateValuePattern: the raw field value must match this regex
            // (anchored, tested as-is) or the URL is dropped outright — used when
            // the value is embedded unencoded into the template and must be a safe
            // token (4dayweek.mjs-style: slug must be `^[A-Za-z0-9][A-Za-z0-9-]*$`,
            // rejecting "a/b" or "a b" rather than building a malformed/unsafe URL).
            if (config.fields.urlTemplateValuePattern && !new RegExp(config.fields.urlTemplateValuePattern).test(String(v))) return '';
            // urlTemplateEncodeValue: percent-encode the raw field value as a
            // single path segment before substitution (phenom.mjs-style: a
            // jobId containing "/" must not be read back as an extra path
            // segment — encodeURIComponent turns "12/34" into "12%2F34").
            const substValue = config.fields.urlTemplateEncodeValue ? encodeURIComponent(String(v)) : String(v);
            let t = config.fields.urlTemplate.replace(config.fields.urlTemplatePlaceholder || '{value}', substValue);
            // urlTemplateSlugField: a second placeholder ("{slug}") derived by
            // slugifying a per-job field (usually the title) — phenom.mjs-style
            // cosmetic job-page slug: normalize, strip combining diacritics,
            // collapse every non-alphanumeric run to one hyphen, trim, and fall
            // back to the literal "job" when nothing alphanumeric survives.
            if (t.includes('{slug}') && config.fields.urlTemplateSlugField) {
              const slugSrc = getPath(job, config.fields.urlTemplateSlugField);
              const slug = String(slugSrc || '')
                .normalize('NFKD')
                .replace(/[̀-ͯ]/g, '')
                .replace(/[^a-zA-Z0-9]+/g, '-')
                .replace(/^-+|-+$/g, '') || 'job';
              t = t.replace('{slug}', slug);
            }
            // urlTemplateRootField: a second placeholder ("{root}") filled from a
            // field on the *root* payload (join.mjs-style: the company slug lives
            // once at state.company.domain, not per-job) rather than per-job data.
            // Falls back to re-deriving the same slug from entry.careers_url via
            // urlPattern's own regex when the root field is absent (matches
            // join.mjs's `state.company?.domain || slug` fallback exactly).
            if (t.includes('{root}')) {
              let root = config.fields.urlTemplateRootField ? getPath(json, config.fields.urlTemplateRootField) : '';
              if (!root && config.urlPattern) {
                const m = (entry.careers_url || '').match(new RegExp(config.urlPattern.regex));
                root = m?.[1] || '';
              }
              t = t.replace('{root}', String(root || ''));
            }
            return t;
          })()
        : config.urlFallbackChain
        ? resolveUrlFromChain(job, config.urlFallbackChain, !!config.urlHttpsOnly, config.urlHostPattern)
        : (config.urlHttpsOnly
          ? resolveUrlFromChain(job, [config.fields.url], true)
          : (getPath(job, config.fields.url) || ''));
      if (typeof url === 'string') url = url.trim();
      // urlAllowedHosts: board-wide feeds (jobicy.mjs-style) validate each
      // job's own URL against a host allowlist and drop the row on mismatch —
      // distinct from assertAllowedHost, which only guards the API endpoint.
      if (url && config.urlAllowedHosts) {
        try {
          const parsed = new URL(url);
          url = (parsed.protocol === 'https:' && config.urlAllowedHosts.includes(parsed.hostname)) ? parsed.href : '';
        } catch {
          url = '';
        }
      }
      // urlRequireAbsolute: no host allowlist, just require an absolute
      // http(s) URL (remotive.mjs-style board-wide feed — any host is fine).
      if (url && config.urlRequireAbsolute && !/^https?:\/\//i.test(url)) url = '';
      if (!url && config.requireUrl !== false) return null;
      // titleFallbackChain: try multiple JSON paths in order for the title
      // field (joinup.mjs-style: `title || headline`), first truthy wins.
      let title = (config.titleFallbackChain
        ? config.titleFallbackChain.map((p) => getPath(job, p)).find((v) => v) || ''
        : getPath(job, config.fields.title) || '').toString();
      // decodeHtmlEntities: titles arrive HTML-escaped/tag-wrapped on some
      // boards (phenom.mjs-style: "R&amp;D Engineer") — strip tags, decode
      // entities via the shared decoder, collapse whitespace. Off by default
      // (every prior recipe's title is a plain string already).
      title = config.decodeHtmlEntities
        ? decodeEntities(title.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
        : title.trim();
      // titleRequired: board-wide feeds drop a row with no title instead of
      // emitting it blank (mirrors remotive.mjs/jobicy.mjs).
      if (!title && config.titleRequired) return null;
      // locationRemoteOverride: when a boolean flag is truthy, location becomes
      // exactly the literal (e.g. "Remote"), REPLACING whatever fields.location
      // would resolve to — not appended (distinct from remoteAppend below).
      // Mirrors getonbrd.mjs: remote===true means "Remote" outright, no country
      // list joined in. Skips fields.location entirely when it fires.
      const remoteOverride = config.locationRemoteOverride;
      let location;
      if (remoteOverride && getPath(job, remoteOverride.flagPath)) {
        location = remoteOverride.literal;
      } else {
        // locationFallbackChain: try multiple JSON paths in order for the
        // location field (phenom.mjs-style: `location || cityStateCountry ||
        // cityState`), first truthy wins — distinct from fields.location's
        // single path, and from locationFallbackParts, which only fires
        // once this whole resolution comes up empty.
        const raw = config.fields.locationFallbackChain
          ? config.fields.locationFallbackChain.map((p) => getPath(job, p)).find((v) => v)
          : getPath(job, config.fields.location);
        // A location field that resolves to an array (getonbrd.mjs's
        // attributes.countries) is joined with locationArraySeparator
        // (default ", ") instead of being treated as an opaque object.
        // locationObjectFields: a location field that can be EITHER a plain
        // string OR an object (joinup.mjs-style: string | {name, city}) reads
        // the object case via the first present sub-field in this list.
        location = Array.isArray(raw)
          ? raw
              .map((v) => (typeof v === 'string' ? v.trim() : (v && typeof v === 'object' ? v[config.locationArrayNameField || 'name'] : '')))
              .filter((v) => typeof v === 'string' && v.trim())
              .join(config.locationArraySeparator ?? ', ')
          : (typeof raw === 'object' && raw !== null && config.locationObjectFields)
          ? (config.locationObjectFields.map((f) => raw[f]).find((v) => typeof v === 'string' && v) || '')
          : (raw || '');
      }
      // decodeHtmlEntities applies to a directly-resolved location the same
      // way it applies to title — but NOT to the assembled-parts fallback
      // just below, matching phenom.mjs's jobLocation(), which only decodes
      // the direct field, never the city/state/country join.
      if (location && config.decodeHtmlEntities) {
        location = decodeEntities(String(location).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
      }
      if (!location && config.locationFallbackParts) location = assembleLocationParts(job, config.locationFallbackParts, config.locationPartsSeparator);
      if (config.fields.locationList) location = mergeLocationList(location, getPath(job, config.fields.locationList));
      if (config.remoteAppend) location = applyRemoteAppend(location, job, config);
      if (config.locationValueMarker) location = applyLocationValueMarker(location, job, config);
      if (typeof location === 'string') location = location.trim();
      // fields.company: per-job company path (jobicy.mjs-style), trimmed,
      // falling back to entry.name, then to a literal companyDefault. Absent
      // fields.company, every prior recipe's behavior is unchanged: company
      // is always entry.name.
      let company = entry.name || config.companyDefault;
      if (config.companyFromUrlPathSegment) {
        // companyFromUrlPathSegment: derive from a URL path segment
        // (landingjobs.mjs-style — the employer only appears in the posting
        // URL, e.g. /at/<slug>/<job>), falling back to entry.name then
        // companyDefault, same precedence as the original scraper.
        const trimmedEntryName = typeof entry.name === 'string' ? entry.name.trim() : entry.name;
        company = (url && companyFromUrlPathSegment(url, config.companyFromUrlPathSegment)) || trimmedEntryName || config.companyDefault || '';
      } else if (config.companyFallbackChain) {
        // companyFallbackChain: try multiple JSON paths in order (4dayweek.mjs-
        // style: `company_name` then nested `company.name`), first non-blank
        // string wins — distinct from the single-path fields.company below.
        const hit = config.companyFallbackChain
          .map((p) => getPath(job, p))
          .find((v) => typeof v === 'string' && v.trim());
        const trimmedEntryName = typeof entry.name === 'string' ? entry.name.trim() : entry.name;
        company = (typeof hit === 'string' ? hit.trim() : '') || trimmedEntryName || config.companyDefault || '';
      } else if (config.fields.company) {
        const raw = getPath(job, config.fields.company);
        const trimmed = typeof raw === 'string' ? raw.trim() : '';
        company = trimmed || entry.name || config.companyDefault || '';
      }
      /** @type {any} */
      const out = {
        title,
        url,
        company,
        location,
      };
      if (config.fields.postedAt) {
        // postedAt as an array of paths: first path with a defined value wins
        // (meituan.mjs-style refreshTime ?? firstPostTime fallback).
        const raw = Array.isArray(config.fields.postedAt)
          ? config.fields.postedAt.map((path) => getPath(job, path)).find((v) => v !== undefined && v !== null)
          : getPath(job, config.fields.postedAt);
        // postedAtCnDate: parses a "YYYY年MM月DD日" literal Chinese date string
        // (tencent.mjs-style) — NaN-safe, undefined on no match or bad values.
        if (config.postedAtCnDate) {
          if (typeof raw === 'string') {
            const m = raw.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);
            if (m) {
              const ts = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
              if (!Number.isNaN(ts)) out.postedAt = ts;
            }
          }
        } else
        // postedAtAutoScale: the field can be EITHER an ISO string OR a numeric
        // epoch of ambiguous scale (joinup.mjs-style) — a number below 1e12 is
        // treated as Unix SECONDS (×1000), at/above as already ms; non-positive
        // values are treated as missing (never dated to 1970) rather than
        // being emitted as a bogus epoch-0 postedAt.
        if (config.postedAtAutoScale) {
          if (typeof raw === 'number') {
            if (Number.isFinite(raw) && raw > 0) out.postedAt = raw < 1_000_000_000_000 ? raw * 1000 : raw;
          } else if (typeof raw === 'string') {
            const parsed = Date.parse(raw);
            if (!Number.isNaN(parsed) && parsed > 0) out.postedAt = parsed;
          }
        } else if (typeof raw === 'number') {
          out.postedAt = config.postedAtSecondsToMs ? raw * 1000 : raw;
        } else if (!config.postedAtNumericOnly && typeof raw === 'string') {
          const parsed = Date.parse(raw);
          if (!Number.isNaN(parsed)) out.postedAt = parsed;
        }
      }
      // descriptionJoin: builds `description` by joining several JSON paths,
      // each optionally prefixed with a literal label (tencent.mjs-style:
      // "BG: {p.BGName}\n类别: {p.CategoryName}\n..."), falsy/blank parts
      // dropped, joined with '\n'. `raw: true` entries pass the path's value
      // through unprefixed (e.g. a free-text responsibility/JD field).
      if (config.descriptionJoin) {
        out.description = config.descriptionJoin
          .map((part) => {
            let v;
            if (part.arrayNamesPath) {
              const arr = getPath(job, part.arrayNamesPath);
              v = Array.isArray(arr)
                ? arr.map((x) => (typeof x === 'string' ? x : x?.[part.nameField || 'name'])).filter(Boolean).join(part.separator ?? '/')
                : '';
            } else if (part.experienceRange) {
              // experienceRange: formats a {from, to} years-of-experience
              // object (either side optionally null/absent) into a labeled
              // range string using the part's literal suffix/joiner text —
              // pure string assembly from data, no code (alibaba.mjs-style
              // formatExperience()).
              const exp = getPath(job, part.path);
              const from = exp && Number.isFinite(exp[part.fromField || 'from']) ? exp[part.fromField || 'from'] : null;
              const to = exp && Number.isFinite(exp[part.toField || 'to']) ? exp[part.toField || 'to'] : null;
              if (from != null && to != null) v = `${from}${part.rangeJoiner ?? '-'}${to}${part.unitSuffix ?? ''}`;
              else if (from != null) v = `${from}${part.openSuffix ?? part.unitSuffix ?? ''}`;
              else if (to != null) v = `${to}${part.underSuffix ?? part.unitSuffix ?? ''}`;
              else v = '';
            } else {
              v = getPath(job, part.path);
            }
            if (v === undefined || v === null || v === '') return '';
            return part.raw ? String(v) : `${part.prefix}${v}`;
          })
          .filter(Boolean)
          .join('\n');
        if (config.descriptionMaxLength) out.description = out.description.slice(0, config.descriptionMaxLength);
      }
      for (const [outField, path] of Object.entries(config.passthroughFields || {})) {
        const val = getPath(job, path);
        out[outField] = typeof val === 'string' ? val : '';
      }
      if (config.secondaryEnrichment) out.__leafId = getPath(job, config.secondaryEnrichment.leafIdField);
      return out;
    })
    .filter(Boolean);
}
