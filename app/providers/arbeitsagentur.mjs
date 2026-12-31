// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Arbeitsagentur (Bundesagentur für Arbeit) provider — hits the public Jobsuche
// REST API (the same endpoint arbeitsagentur.de uses). Thin binding onto the
// json_api adapter family (ADR-0015/ADR-0018): the fetch/host-guard/field-
// mapping mechanics for one page live in adapter-families/json-api.mjs
// (fetchJsonApi), including this recipe's opt-in `headers`/`timeoutMs`
// (json-static-headers capability). The keyword loop, the optional nationwide
// remote pass, and cross-pass dedup stay here because they are genuinely
// per-entry/dynamic (wo/umkreis/days/size vary per portals.yml row; a
// keywordPaged recipe's extraParams are static) — see Atlas ADR for the full
// rationale on why this is a thin binding rather than a pure recipe.
//
// Configure via a `job_boards` (or `tracked_companies`) entry with
// `provider: arbeitsagentur` and an `arbeitsagentur:` block:
//
//   - name: Arbeitsagentur — ML/KI Deutschland
//     provider: arbeitsagentur
//     arbeitsagentur:
//       keywords: ["Machine Learning Engineer", "Data Scientist"]  # required
//       wo: Berlin              # optional anchor city; omit for nationwide
//       umkreis: 50             # km radius around `wo` (default 50)
//       days: 30                # recency window in days (default 30)
//       size: 100               # results per keyword (1–100, default 100)
//       remoteNationwide: true  # also run a nationwide pass keeping remote-eligible hits
//       remoteMatch: filter     # how that pass detects remote (default 'title'):
//                               #   'filter' — server-side `homeoffice=nv_true` query + pagination to narrow
//                               #              the set, then the same title check as 'title'. Recommended:
//                               #              same standard of proof, applied to a far better candidate set.
//                               #              (v4 confirmed `homeofficetyp: VOLLSTAENDIG` per hit via the
//                               #              detail endpoint; v6 no longer serves it to this key — #2494.)
//                               #   'title'  — regex on the job title only (cheap; misses body-level remote)
//                               #   'off'    — skip the remote pass entirely
//       remoteMaxPages: 10      # 'filter' mode: max pages to paginate (size each); default 1
//     enabled: true

import { fetchJsonApi } from '../adapter-families/json-api.mjs';

// v6. The v4 search and detail endpoints both 404 as of 2026-08-04 (#2494);
// v5 does too. v6 keeps every query parameter this provider sends
// (was/wo/umkreis/veroeffentlichtseit/angebotsart/homeoffice/page/size) but
// renames the response fields — see the recipe `fields` below.
const API_URL = 'https://rest.arbeitsagentur.de/jobboerse/jobsuche-service/pc/v6/jobs';
const PUBLIC_CLIENT_ID = 'jobboerse-jobsuche'; // public client key the arbeitsagentur.de UI uses
const DETAIL_BASE = 'https://www.arbeitsagentur.de/jobsuche/jobdetail/';
const REMOTE_RE = /(remote|homeoffice|home[-\s]?office|ortsunabh|deutschlandweit|bundesweit|100\s*%|full[-\s]?remote|fully remote)/i;

// Clamp a runtime integer into [min, max], falling back to `def` for NaN, so a
// stray portals.yml value can't produce empty (size=0) or pathological queries.
function intInRange(val, def, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/**
 * Reads and sanitizes the entry's `arbeitsagentur:` config block.
 * @param {{ arbeitsagentur?: any }} entry
 * @returns {{ keywords: string[], wo: string, umkreis: number, days: number, size: number, remoteNationwide: boolean, remoteMatch: 'title'|'filter'|'off', remoteMaxPages: number }}
 */
export function parseArbeitsagenturConfig(entry) {
  const cfg = (entry && entry.arbeitsagentur) || {};
  const keywords = Array.isArray(cfg.keywords)
    ? cfg.keywords.filter(k => typeof k === 'string' && k.trim()).map(k => k.trim())
    : [];
  return {
    keywords,
    wo: typeof cfg.wo === 'string' ? cfg.wo.trim() : '',
    umkreis: intInRange(cfg.umkreis, 50, 0, 1000), // km; only used when `wo` is set
    days: intInRange(cfg.days, 30, 1, 1000),       // recency window
    size: intInRange(cfg.size, 100, 1, 100),       // results per keyword (API max 100)
    remoteNationwide: cfg.remoteNationwide === true,
    remoteMatch: ['title', 'filter', 'off'].includes(cfg.remoteMatch) ? cfg.remoteMatch : 'title',
    remoteMaxPages: intInRange(cfg.remoteMaxPages, 1, 1, 20),
  };
}

/**
 * Assembles a human-readable location from v6's `stellenlokationen` array —
 * pure re-derivation kept for fixture parity; the live path now gets the same
 * string via the recipe's `fields.location` + `passthroughFields.land`
 * post-processing in fetchAaPage() below (they must stay in lockstep — see
 * the parity test in tests/providers/arbeitsagentur.test.mjs).
 * @param {any} lokationen
 */
export function buildLocation(lokationen) {
  if (!Array.isArray(lokationen)) return '';
  const adresse = lokationen[0] && lokationen[0].adresse;
  if (!adresse || typeof adresse !== 'object') return '';
  const loc = String(adresse.ort || '').trim();
  const land = adresse.land;
  if (land && !/deutschland|germany/i.test(land)) return loc ? `${loc}, ${land}` : String(land);
  return loc;
}

/**
 * Normalizes one raw Arbeitsagentur posting — pure re-derivation kept for
 * fixture parity against the recipe-driven live path (see buildLocation doc).
 * @param {any} job
 * @returns {({title: string, url: string, company: string, location: string, refnr: string}) | null}
 */
export function normalizeJob(job) {
  const refnr = job && job.referenznummer;
  const title = String((job && job.stellenangebotsTitel) || '').trim();
  if (!refnr || !title) return null;
  return {
    title,
    url: DETAIL_BASE + encodeURIComponent(String(refnr)),
    company: String((job && job.firma) || '').trim(),
    location: buildLocation(job && job.stellenlokationen),
    refnr: String(refnr),
  };
}

/**
 * The json_api recipe for one page of the v6 search API. Built fresh per call
 * (not a single static object) because `extraParams` here — was/wo/umkreis/
 * page/size/homeoffice — are per-entry and per-pass, which a stored
 * adapter_recipes row's static config can't express (see module doc).
 * `headers`/`timeoutMs` are the one genuinely static, recipe-shaped piece —
 * the json-static-headers capability (adapter-families/json-api.mjs).
 * @param {Record<string,string>} extraParams
 */
function pageRecipe(extraParams) {
  const params = new URLSearchParams({ page: '1', angebotsart: '1', ...extraParams });
  return {
    errorPrefix: 'arbeitsagentur',
    allowedHosts: ['rest.arbeitsagentur.de'],
    fixedUrl: `${API_URL}?${params.toString()}`,
    headers: { 'X-API-Key': PUBLIC_CLIENT_ID, accept: 'application/json' },
    timeoutMs: 12_000,
    arrayPath: 'ergebnisliste',
    requireArrayShape: true,
    titleRequired: true,
    fields: {
      title: 'stellenangebotsTitel',
      company: 'firma',
      location: 'stellenlokationen.0.adresse.ort',
      url: 'referenznummer',
      urlTemplate: `${DETAIL_BASE}{value}`,
      urlTemplateEncodeValue: true,
    },
    // passthroughFields carries the raw country field through mapJobs
    // unmodified (json-api.mjs coerces it to a string, '' when absent) so the
    // non-DE-country suffix — a two-field derivation buildLocation() does —
    // can be finished here as a post-processing step; the engine's plain
    // fields.location dot-path alone can't express "append country iff not
    // Germany" (a computed field, out of this session's scope per Atlas).
    passthroughFields: { land: 'stellenlokationen.0.adresse.land' },
  };
}

/**
 * Fetches + maps one page via the json_api engine, then finishes the
 * location string exactly like buildLocation(): append the country only when
 * it's set and isn't Germany.
 * @param {{ fetchJson: Function }} ctx
 * @param {Record<string,string>} extraParams
 */
async function fetchAaPage(ctx, extraParams) {
  const jobs = await fetchJsonApi({ name: 'arbeitsagentur' }, ctx, pageRecipe(extraParams));
  for (const j of jobs) {
    if (j.land && !/deutschland|germany/i.test(j.land)) j.location = j.location ? `${j.location}, ${j.land}` : j.land;
    delete j.land;
  }
  return jobs;
}

/** @type {Provider} */
export default {
  id: 'arbeitsagentur',

  /**
   * Fetches and normalizes postings from the Arbeitsagentur Jobsuche API.
   * @param {{ name?: string, arbeitsagentur?: any }} entry
   * @param {{ fetchJson: (url: string, opts?: object) => Promise<any> }} ctx
   * @returns {Promise<Array<{title: string, url: string, company: string, location: string}>>}
   */
  async fetch(entry, ctx) {
    const { keywords, wo, umkreis, days, size, remoteNationwide, remoteMatch, remoteMaxPages } = parseArbeitsagenturConfig(entry);
    if (!keywords.length) {
      throw new Error(`arbeitsagentur: entry "${entry.name || '(unnamed)'}" has no arbeitsagentur.keywords[]`);
    }

    /** @param {string} was @param {Record<string,string>} [extra] */
    const fetchKeyword = (was, extra = {}) =>
      fetchAaPage(ctx, { was, size: String(size), veroeffentlichtseit: String(days), ...extra });

    const byUrl = new Map();
    const errors = [];
    let succeeded = 0; // keywords whose primary pass completed (i.e. the source answered)
    for (const kw of keywords) {
      let primary;
      try {
        // Pass A: commutable radius around `wo`, or a single nationwide pass.
        primary = wo
          ? await fetchKeyword(kw, { wo, umkreis: String(umkreis) })
          : await fetchKeyword(kw);
        succeeded++;
      } catch (err) {
        // Recall-first: tolerate a single failed keyword and keep going.
        errors.push(`"${kw}": ${(err && err.message) || err}`);
        continue;
      }

      // Pass B (optional): a nationwide pass for remote roles hosted at a far
      // HQ (which the radius pass misses). Its failure must NOT discard the
      // primary results already fetched above.
      let wide = [];
      if (wo && remoteNationwide && remoteMatch !== 'off') {
        try {
          if (remoteMatch === 'filter') {
            for (let page = 1; page <= remoteMaxPages; page++) {
              const res = await fetchAaPage(ctx, { was: kw, size: String(size), veroeffentlichtseit: String(days), homeoffice: 'nv_true', page: String(page) });
              wide.push(...res);
              if (res.length < size) break; // short page → done
            }
          } else { // 'title'
            wide = (await fetchKeyword(kw)).filter(j => REMOTE_RE.test(j.title));
          }
        } catch (err) {
          errors.push(`"${kw}" (remote pass): ${(err && err.message) || err}`);
        }
      }

      // Pass A (commutable) keeps its city as-is. Dedup by url — bijective
      // with refnr here, since url is built as DETAIL_BASE + refnr.
      for (const job of primary) if (!byUrl.has(job.url)) byUrl.set(job.url, job);

      // Pass B roles get a `Deutschlandweit (Homeoffice)` marker, which makes
      // scan.mjs's commute-based location_filter rescue them via always_allow
      // instead of dropping them on a far office city. Applied only on
      // evidence: 'title' — the title claims remote, take it at face value;
      // 'filter' — the query narrowed the set but the title still has to
      // claim it.
      for (const job of wide) {
        if (byUrl.has(job.url)) continue;
        if (remoteMatch !== 'filter' || REMOTE_RE.test(job.title)) {
          job.location = job.location ? `${job.location} · Deutschlandweit (Homeoffice)` : 'Deutschlandweit (Homeoffice)';
        }
        byUrl.set(job.url, job);
      }
    }

    // Total outage = every primary request failed. A keyword that answered
    // with zero results is not an outage, so key off the success count, not
    // the deduped result size — otherwise a legitimately-empty search throws.
    if (succeeded === 0 && errors.length) {
      throw new Error(`arbeitsagentur: all ${keywords.length} keyword request(s) failed — ${errors[0]}`);
    }

    return [...byUrl.values()];
  },
};
