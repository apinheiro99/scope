// @ts-check
import { sleep } from '../providers/_http.mjs';
import { decodeEntities } from '../providers/_html-entities.mjs';

// html_listing adapter family — generic engine for "fetch one server-rendered
// HTML listing page, jobs are repeated card blocks, fields come from small
// per-block regexes". Covers providers/hecklerkoch.mjs and
// providers/rheinmetall.mjs today (both single-company SSR vacancy lists with
// no JSON API — split the page into per-job blocks, extract id/url/title/
// [location] from each, dedup by id). Behavior lives here; every provider
// particular (host, default path, block boundary, field regexes, pagination)
// is a recipe row in adapter_recipes.config_json — never new code.
//
// Recipe config shape (config_json):
// {
//   "trustedHost": "heckler-koch.com",  // exact host or subdomain-of, required
//   "defaultPath": "/de/Karriere/Stellenangebote", // used when the entry's URL
//                                       // doesn't already match listPathMatch
//   "listPathMatch": "Stellenangebote", // regex (no flags) tested against the
//                                       // resolved URL's pathname; a match keeps
//                                       // the entry's own path+origin, otherwise
//                                       // origin + defaultPath is used
//   "block": {
//     "mode": "matchAll" | "split",
//     "pattern": "<a\\b[^>]*href=\"(https://.../jobposting/([a-z0-9]+))\"[\\s\\S]*?</a>",
//                                       // matchAll: global regex; each match's
//                                       // full text [0] is one block, groups
//                                       // are read again below (hecklerkoch)
//     "marker": "<div class=\"flex gap-0.5 group\">"
//                                       // split: literal string; html.split(marker)
//                                       // .slice(1) gives one block per card,
//                                       // the marker itself NOT included
//                                       // (rheinmetall)
//   },
//   "fields": {
//     "idUrl": "href=\"(/en/job/[^\"]+/(\\d+))\"",  // regex on the block; group 1
//                                       // is the (possibly relative) job URL,
//                                       // group 2 is the dedup id. If the
//                                       // "matchAll" block pattern itself already
//                                       // captures url/id, "idUrl" may be omitted
//                                       // and idUrlFromBlockMatch: true used instead.
//     "idUrlFromBlockMatch": true,      // read url/id from the block-pattern's own
//                                       // groups 1/2 instead of a separate "idUrl"
//                                       // regex (hecklerkoch-style single-regex block)
//     "urlIsRelative": true,            // resolve the captured url against the
//                                       // listing page's origin
//     "title": "md:text-xl[^\"]*\">([\\s\\S]*?)</div>", // regex on the block, group 1
//     "titleFallbackFromUrlSlug": false, // when title is empty/absent, derive a
//                                       // human title from the URL's slug segment
//                                       // (decodeURIComponent + "_" -> " ")
//     "location": "class=\"flex flex-wrap mr-6\">([\\s\\S]*?)</div>", // optional,
//                                       // regex on the block, group 1
//     "locationSeparator": "|",         // optional — split the extracted location
//                                       // text on this and keep the LAST part
//                                       // (rheinmetall's "Company GmbH | City")
//   },
//   "pagination": {                     // omit entirely for a single-page fetch
//     "param": "page",                  // query param name
//     "start": 1,                       // first page number
//     "maxPages": 150,
//     "maxJobs": 1500,
//     "delayMs": 150                    // polite pacing between page 2+ requests
//   },
//   "errorPrefix": "hecklerkoch"        // used in the "cannot resolve list URL"
//                                       // / "no rows" warning messages
// }
//
// Field mapping is always: { title, url, company: entry.name, location }.
// No JSON, no auth headers beyond a plain `accept: text/html` GET.

/** @param {string} s */
function clean(s) {
  return decodeEntities(String(s).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/** Resolve the listing URL from entry.api/entry.careers_url against the recipe. */
export function resolveListUrl(entry, config) {
  const raw = entry?.api || entry?.careers_url || '';
  if (typeof raw !== 'string' || !raw) return null;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.host.toLowerCase();
  const trusted = config.trustedHost.toLowerCase();
  if (host !== trusted && !host.endsWith(`.${trusted}`)) return null;
  if (config.listPathMatch && new RegExp(config.listPathMatch, 'i').test(u.pathname)) {
    return `${u.origin}${u.pathname.replace(/\/$/, '')}` || `${u.origin}${u.pathname}`;
  }
  return `${u.origin}${config.defaultPath}`;
}

/** Split HTML into per-job blocks per the recipe's block-extraction mode. */
function extractBlocks(html, config) {
  const { mode, pattern, marker } = config.block;
  if (mode === 'split') {
    return html.split(marker).slice(1).map((body) => ({ body, match: null }));
  }
  const re = new RegExp(pattern, 'gi');
  const out = [];
  let m;
  while ((m = re.exec(html)) !== null) {
    out.push({ body: m[0], match: m });
  }
  return out;
}

/**
 * Parse one listing-page HTML string into normalized {id, title, url, location} rows.
 * @param {string} html
 * @param {string} origin
 * @param {object} config recipe config_json
 */
export function parseListingPage(html, origin, config) {
  if (typeof html !== 'string') return [];
  const { fields } = config;
  const out = [];
  const seen = new Set();
  for (const { body, match } of extractBlocks(html, config)) {
    let url;
    let id;
    if (fields.idUrlFromBlockMatch && match) {
      url = match[1];
      id = match[2];
    } else {
      const idUrlM = body.match(new RegExp(fields.idUrl));
      if (!idUrlM) continue;
      url = idUrlM[1];
      id = idUrlM[2];
    }
    if (!url || !id || seen.has(id)) continue;

    let title = '';
    if (fields.title) {
      const titleM = body.match(new RegExp(fields.title));
      if (titleM) title = clean(titleM[1]);
    }
    if (!title && fields.titleFallbackFromUrlSlug) {
      const segs = url.split('/').filter(Boolean);
      const slug = segs[segs.length - 2] || segs[segs.length - 1] || '';
      title = clean(decodeURIComponent(slug).replace(/_/g, ' '));
    }
    if (!title) continue;

    let location = '';
    if (fields.location) {
      const locM = body.match(new RegExp(fields.location));
      if (locM) {
        location = clean(locM[1]);
        if (fields.locationSeparator && location.includes(fields.locationSeparator)) {
          location = location.split(fields.locationSeparator).pop().trim();
        }
      }
    }

    const absUrl = fields.urlIsRelative ? decodeEntities(url).replace(/^https?:\/\/[^/]*/, '') : decodeEntities(url);
    const fullUrl = fields.urlIsRelative ? origin + absUrl : absUrl;
    seen.add(id);
    out.push({ id, title, url: fullUrl, location });
  }
  return out;
}

/** @param {object} entry @param {object} config @returns {{url: string} | null} */
export function detectEntry(entry, config) {
  const url = entry?.api || entry?.careers_url || '';
  if (typeof url !== 'string') return null;
  return resolveListUrl({ api: url }, config) ? { url } : null;
}

/**
 * Generic fetch: resolve the listing URL, walk pages (if configured),
 * dedup rows by id, map to normalized jobs.
 * @param {object} entry @param {object} ctx @param {object} config
 */
export async function fetchHtmlListing(entry, ctx, config) {
  const listUrl = resolveListUrl(entry, config);
  if (!listUrl) {
    throw new Error(`${config.errorPrefix || 'html_listing'}: cannot resolve list URL for ${entry.name}`);
  }
  const origin = new URL(listUrl).origin;
  const p = config.pagination;
  const jobs = [];
  const seen = new Set();
  const wait = (ms) => (ctx.sleep ? ctx.sleep(ms) : sleep(ms));
  // config.headers/config.timeoutMs are opt-in recipe transport overrides —
  // absent, requests are byte-identical to before this capability existed.
  // config.headers is spread first so a recipe CAN override accept, but the
  // default accept survives when it doesn't set one.
  const fetchOpts = { headers: { accept: 'text/html', ...(config.headers || {}) } };
  if (config.timeoutMs) fetchOpts.timeoutMs = config.timeoutMs;

  if (!p) {
    const html = await ctx.fetchText(listUrl, fetchOpts);
    for (const row of parseListingPage(html, origin, config)) {
      jobs.push({ title: row.title, url: row.url, company: entry.name, location: row.location });
      if (config.maxJobs && jobs.length >= config.maxJobs) break;
    }
    return jobs;
  }

  const maxPages = p.maxPages || 150;
  const maxJobs = p.maxJobs || 1500;
  for (let i = 0; i < maxPages; i++) {
    const page = p.start + i;
    if (i > 0 && p.delayMs) await wait(p.delayMs);
    const pageUrl = `${listUrl}?${p.param}=${page}`;
    const html = await ctx.fetchText(pageUrl, fetchOpts);
    const rows = parseListingPage(html, origin, config);
    if (rows.length === 0) {
      if (page === p.start) console.warn(`${config.errorPrefix || 'html_listing'}: page 1 returned no rows for ${entry.name} — markup may have changed`);
      break;
    }
    let fresh = 0;
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      fresh++;
      jobs.push({ title: row.title, url: row.url, company: entry.name, location: row.location });
    }
    if (fresh === 0) break;
    if (jobs.length >= maxJobs) break;
  }
  return jobs.slice(0, maxJobs);
}

/** Build a Provider object bound to a fixed recipe config (used by thin per-provider wrappers). */
export function makeHtmlListingProvider(id, config) {
  return {
    id,
    detect: (entry) => detectEntry(entry, config),
    fetch: (entry, ctx) => fetchHtmlListing(entry, ctx, config),
  };
}
