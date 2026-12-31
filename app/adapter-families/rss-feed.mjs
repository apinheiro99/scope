// @ts-check
// rss_feed adapter family — generic engine for "fetch one public RSS/XML
// feed, jobs are <item> blocks, fields come from simple tag extraction".
// Covers providers/jobspresso.mjs, providers/nodesk.mjs,
// providers/weworkremotely.mjs today (all board-wide, no-auth RSS feeds
// parsed by the same tiny dependency-free tag-extractor approach). Behavior
// lives here; every provider particular (feed URL, trusted host, tag names,
// title-splitting) is a recipe row in adapter_recipes.config_json — never
// new code.
//
// Recipe config shape (config_json):
// {
//   "feedUrl": "https://jobspresso.co/?feed=job_feed", // fixed feed URL — OR:
//   "feedUrlTemplate": "https://www.higheredjobs.com/rss/categoryFeed.cfm?catID={value}",
//                                       // per-entry feed URL: "{value}" is replaced
//                                       // with entry[feedUrlField] when present and
//                                       // a positive integer, else feedUrlDefault
//                                       // (higheredjobs.mjs-style category feeds).
//                                       // Set exactly one of feedUrl/feedUrlTemplate.
//   "feedUrlField": "cat_id",           // entry field read for feedUrlTemplate
//   "feedUrlDefault": 68,               // fallback value when feedUrlField is absent
//                                       // or not a positive integer
//   "trustedHost": "jobspresso.co",     // exact host, or subdomain-of when
//                                       // matching a <link> value (cleanUrl)
//   "hostPattern": "^[a-z0-9-]+\\.teamtailor\\.com$", // alternative to trustedHost:
//                                       // regex the feed host must match for
//                                       // auto-detected entries. Set exactly one
//                                       // of trustedHost/hostPattern.
//   "explicitProviderId": "teamtailor", // when set, an entry with
//                                       // entry.provider === this id may use ANY
//                                       // https host for the feed (branded-domain
//                                       // opt-in) instead of being pinned to
//                                       // hostPattern/trustedHost — teamtailor-style.
//   "feedUrlFromEntryHost": "/jobs.rss", // alternative to feedUrl/feedUrlTemplate:
//                                       // derive the feed URL from whichever host
//                                       // entry.api/entry.careers_url already has
//                                       // (once validated), appending this fixed
//                                       // path — instead of a literal/templated URL.
//   "urlHostUnrestricted": true,        // when set, the job <link> field is NOT
//                                       // required to be on trustedHost/hostPattern
//                                       // (only https + well-formed) — teamtailor
//                                       // job links commonly live on a branded
//                                       // careers domain distinct from the feed host.
//   "errorPrefix": "jobspresso",        // prefixes the fetch-time invalid/
//                                       // untrusted-host errors on feedUrl
//   "itemTag": "item",                  // block tag to split the feed on (default "item")
//   "fields": {
//     "url": "link",                    // tag name(s) holding the job URL — a single
//                                        // string, or an ordered list tried until one
//                                        // is non-empty (cryptocurrencyjobs-style:
//                                        // ["link", "guid"] falls back to <guid> when
//                                        // <link> is absent)
//     "title": "title",                 // tag name holding the raw title
//     "postedAt": "pubDate",            // tag name holding a parseable date string
//     "location": ["region", "category"] // tag name(s) tried in order until one
//                                        // is non-empty (nodesk has none; wwr
//                                        // tries region then category); a single
//                                        // string is also accepted
//   },
//   "titleSplit": {                     // optional — split the raw <title> into
//     "pattern": "at" | "colon",        // {title, company}; omit to keep the raw
//                                        // title as-is and always use companyDefault.
//                                        // "at": last " at " splits "Role at Company"
//                                        // (jobspresso has no title-split — company
//                                        // comes from a dedicated tag instead — so
//                                        // this is optional per-recipe).
//                                        // "colon": first ":" splits "Company: Role"
//                                        // (weworkremotely-style)
//   },
//   "companyTag": "job_listing:company", // optional — read company from a
//                                        // dedicated tag (or ordered list of
//                                        // tag names, first non-empty wins —
//                                        // larajobs-style: "job:company" then
//                                        // "dc:creator") instead of/before
//                                        // titleSplit (jobspresso-style)
//   "companyDefault": "NoDesk",          // fallback when neither companyTag nor
//                                        // titleSplit nor descriptionSplit yields
//                                        // a non-empty company
//   "locationCityCountry": {             // optional — alternative to
//                                        // fields.location: join two tags with
//                                        // ", " (skipping either if empty), and
//                                        // when that join is empty, fall back to
//                                        // a literal when a remote-status tag
//                                        // matches one of remoteValues
//                                        // (teamtailor-style: tt:city+tt:country,
//                                        // else "Remote" when remoteStatus is
//                                        // "fully"/"temporary"). Takes priority
//                                        // over fields.location when both set.
//     "cityTag": "tt:city",
//     "countryTag": "tt:country",
//     "remoteTag": "remoteStatus",
//     "remoteValues": ["fully", "temporary"], // case-insensitive match -> remoteLiteral
//     "remoteLiteral": "Remote"
//   },
//   "descriptionSplit": {                // optional — derive {company, location}
//     "tag": "description",              // from a tag formatted "Company (City, ST)"
//     "mode": "parenSuffix"               // (higheredjobs.mjs-style): split on the
//                                        // LAST " (", company = text before it,
//                                        // location = text inside the trailing
//                                        // parens (or after "(" when unclosed).
//                                        // No parens -> whole text is the company,
//                                        // location stays ''. Lowest priority: only
//                                        // used when companyTag/titleSplit produced
//                                        // no company AND config.fields.location
//                                        // produced no location.
//   },
//   "locationLiteral": "Remote",         // optional — fixed location value used when
//                                        // no other location source produced a value
//                                        // (cryptocurrencyjobs-style: 100% remote board,
//                                        // no location tag exists in the feed at all).
//   "descriptionField": "description",  // optional — tag whose text is copied verbatim
//                                        // into the output job's `description` field
//                                        // (cryptocurrencyjobs-style free JD passthrough;
//                                        // distinct from descriptionSplit, which PARSES
//                                        // the tag for company/location and never
//                                        // surfaces it as output).
//   "doubleDecodeEntities": true         // optional — run entity-decoding twice on
//                                        // title/company/location/description
//                                        // (cryptocurrencyjobs' feed generator
//                                        // double-encodes at the source; exactly two
//                                        // passes, never decode-until-stable). Default:
//                                        // one pass (current behavior for every other
//                                        // recipe).
// }

import { decodeEntities } from '../providers/_html-entities.mjs';

/** Resolve a tag's inner text: unwrap CDATA, else decode entities. */
function extractText(inner) {
  const cdata = inner.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
  if (cdata) return cdata[1].trim();
  return decodeEntities(inner).trim();
}

/** Extract the text of the first <tag>...</tag> in a block. '' when absent. */
function tagText(block, tag) {
  const m = block.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
  return m ? extractText(m[1]) : '';
}

/** First non-empty tag among a name or ordered list of names. */
function firstTagText(block, tagOrList) {
  const tags = Array.isArray(tagOrList) ? tagOrList : [tagOrList];
  for (const tag of tags) {
    const v = tagText(block, tag);
    if (v) return v;
  }
  return '';
}

/** Keep only absolute HTTPS links on the trusted host (or a subdomain of it). */
function cleanUrl(value, trustedHost) {
  if (!value) return '';
  const trimmed = value.trim();
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const trusted = host === trustedHost || host.endsWith(`.${trustedHost}`);
    return parsed.protocol === 'https:' && trusted ? parsed.href : '';
  } catch {
    return '';
  }
}

/** Keep any well-formed absolute HTTPS link, no host restriction. */
function cleanUrlUnrestricted(value) {
  if (!value) return '';
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'https:' ? parsed.href : '';
  } catch {
    return '';
  }
}

/**
 * Does `hostname` satisfy the recipe's trust rule for an auto-detected
 * (non-explicit) entry? Exactly one of trustedHost/hostPattern is set.
 */
function isAutoTrustedHost(hostname, config) {
  if (config.hostPattern) return new RegExp(config.hostPattern).test(hostname);
  const host = hostname.toLowerCase();
  return host === config.trustedHost || host.endsWith(`.${config.trustedHost}`);
}

// NaN-safe Date.parse — `|| undefined` would also coerce a valid epoch 0.
function toEpochMs(value) {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

/**
 * Split a "Company (City, ST)" description into {company, location} — splits
 * on the LAST " (" so a company name containing "(" earlier stays intact;
 * an unclosed paren keeps everything after "(" as location. No " (" at all
 * -> whole text is the company, location ''. Mirrors
 * providers/higheredjobs.mjs's splitDescription() exactly.
 */
function splitParenSuffix(rawText) {
  const text = rawText.trim();
  const open = text.lastIndexOf(' (');
  if (open > 0) {
    const close = text.lastIndexOf(')');
    const company = text.slice(0, open).trim();
    const location = close > open ? text.slice(open + 2, close).trim() : text.slice(open + 2).trim();
    if (company) return { company, location };
  }
  return { company: text, location: '' };
}

/** Resolve config.feedUrl, deriving it from the entry when feedUrlTemplate/feedUrlFromEntryHost is set. */
function resolveFeedUrl(config, entry) {
  if (config.feedUrlFromEntryHost) {
    const raw = entry?.api || entry?.careers_url || '';
    if (typeof raw !== 'string' || !raw) return null;
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'https:') return null;
    return `https://${parsed.hostname}${config.feedUrlFromEntryHost}`;
  }
  if (!config.feedUrlTemplate) return config.feedUrl;
  const v = config.feedUrlField ? entry?.[config.feedUrlField] : undefined;
  const value = Number.isInteger(v) && v > 0 ? v : config.feedUrlDefault;
  return config.feedUrlTemplate.replace('{value}', String(value));
}

/** Split a raw title into {title, company} per the recipe's titleSplit pattern. */
function splitTitle(rawTitle, pattern, defaultCompany) {
  const text = rawTitle.trim();
  if (pattern === 'at') {
    const lower = text.toLowerCase();
    const idx = lower.lastIndexOf(' at ');
    if (idx > 0) {
      const title = text.slice(0, idx).trim();
      const company = text.slice(idx + 4).trim();
      if (title && company) return { title, company };
    }
  } else if (pattern === 'colon') {
    const colon = text.indexOf(':');
    if (colon > 0) {
      const company = text.slice(0, colon).trim();
      const title = text.slice(colon + 1).trim();
      if (company && title) return { company, title };
    }
  }
  return { title: text, company: defaultCompany };
}

/**
 * @param {string} url
 * @param {any} config recipe config_json
 * @param {any} entry portal entry (only entry.provider matters, for explicitProviderId)
 */
function assertFeedUrl(url, config, entry) {
  const errorPrefix = config.errorPrefix || 'rss_feed';
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${errorPrefix}: invalid URL: ${url}`);
  }
  if (parsed.protocol !== 'https:') throw new Error(`${errorPrefix}: URL must use HTTPS: ${url}`);
  const explicit = config.explicitProviderId && entry?.provider === config.explicitProviderId;
  if (!explicit && !isAutoTrustedHost(parsed.hostname, config)) {
    const expected = config.hostPattern || config.trustedHost;
    throw new Error(`${errorPrefix}: untrusted hostname "${parsed.hostname}" - must be ${expected}`);
  }
  return url;
}

/**
 * Parse a board-wide RSS jobs feed per the recipe. Pure — exported for tests.
 * @param {string} xml raw RSS/XML feed body
 * @param {any} config recipe config_json (parsed)
 * @param {{name?: string}} [entry] portal entry (only entry.name matters, for companyDefault fallback)
 * @returns {Array<{title: string, url: string, company: string, location: string, postedAt?: number}>}
 */
export function mapItems(xml, config, entry = {}) {
  if (typeof xml !== 'string') return [];
  const itemTag = config.itemTag || 'item';
  const trustedHost = config.trustedHost;
  const fallbackCompany =
    (typeof entry?.name === 'string' && entry.name.trim()) || config.companyDefault || '';

  const jobs = [];
  const blocks = xml.match(new RegExp(`<${itemTag}\\b[^>]*>[\\s\\S]*?</${itemTag}>`, 'gi')) || [];

  for (const item of blocks) {
    const rawUrl = firstTagText(item, config.fields.url);
    const url = config.urlHostUnrestricted
      ? cleanUrlUnrestricted(rawUrl)
      : cleanUrl(rawUrl, trustedHost);
    if (!url) continue;

    const rawTitle = tagText(item, config.fields.title);
    if (!rawTitle) continue;

    let title = rawTitle.trim();
    let company = config.companyTag ? firstTagText(item, config.companyTag) : '';
    if (!company && config.titleSplit) {
      const split = splitTitle(rawTitle, config.titleSplit.pattern, fallbackCompany);
      title = split.title;
      company = split.company;
    }

    let location;
    if (config.locationCityCountry) {
      const lc = config.locationCityCountry;
      const city = tagText(item, lc.cityTag);
      const country = tagText(item, lc.countryTag);
      const place = [city, country].filter(Boolean).join(', ');
      if (place) {
        location = place;
      } else {
        const remote = tagText(item, lc.remoteTag).toLowerCase();
        location = (lc.remoteValues || []).some((v) => v.toLowerCase() === remote) ? lc.remoteLiteral : '';
      }
    } else {
      location = config.fields.location ? firstTagText(item, config.fields.location) : '';
    }

    // descriptionSplit is lowest priority: only fills in whichever of
    // company/location the tag-based sources above left empty (mirrors
    // higheredjobs.mjs, which has no companyTag/titleSplit/location tag at
    // all — description is its only source for both).
    if (config.descriptionSplit && (!company || !location)) {
      const raw = tagText(item, config.descriptionSplit.tag);
      if (raw) {
        const split = splitParenSuffix(raw);
        if (!company) company = split.company;
        if (!location) location = split.location;
      }
    }

    if (!company) company = fallbackCompany;
    if (!location && config.locationLiteral) location = config.locationLiteral;

    const postedAt = config.fields.postedAt ? toEpochMs(tagText(item, config.fields.postedAt)) : undefined;

    let description = config.descriptionField ? tagText(item, config.descriptionField) : '';

    if (config.doubleDecodeEntities) {
      title = decodeEntities(title);
      company = decodeEntities(company);
      location = decodeEntities(location);
      if (description) description = decodeEntities(description);
    }

    const job = { title, company, location, url };
    if (description) job.description = description;
    if (postedAt !== undefined) job.postedAt = postedAt;
    jobs.push(job);
  }

  return jobs;
}

/**
 * Fetch + parse the recipe's feed. Thin providers call this from `fetch()`.
 * @param {any} entry portal entry
 * @param {{fetchText: Function}} ctx
 * @param {any} config recipe config_json (parsed)
 */
export async function fetchRssFeed(entry, ctx, config) {
  const errorPrefix = config.errorPrefix || 'rss_feed';
  const resolved = resolveFeedUrl(config, entry);
  if (!resolved) throw new Error(`${errorPrefix}: cannot derive feed URL for ${entry?.name || 'entry'}`);
  const feedUrl = assertFeedUrl(resolved, config, entry);
  // redirect:'error' prevents SSRF via server-side redirects; combined with
  // assertFeedUrl above it keeps the request pinned to config.trustedHost.
  // config.headers/config.timeoutMs are opt-in recipe transport overrides —
  // absent, the request is byte-identical to before this capability existed.
  const opts = { redirect: 'error' };
  if (config.headers && Object.keys(config.headers).length) opts.headers = config.headers;
  if (config.timeoutMs) opts.timeoutMs = config.timeoutMs;
  const text = await ctx.fetchText(feedUrl, opts);
  return mapItems(text, config, entry);
}
