// Ashby provider — hits the public posting-api endpoint.
// Auto-detects from careers_url pattern `https://jobs.ashbyhq.com/<slug>`.
//
// Ashby's public posting-api carries a ~10s+ server-side latency floor
// (response time is independent of board size) and rate-limits repeated
// unauthenticated hits. The global default timeout (10s, providers/_http.mjs)
// sits right on that floor, so requests race the timeout and abort. We give
// Ashby a longer timeout plus a backoff+jitter retry (the backoff spaces
// requests out to dodge rate-limiting).
// See .planning/codebase/ashby-scan-abort-diagnosis.md.
// @ts-ignore -- _http.mjs is a plain JS module without declarations
import { fetchJsonWithRetry } from './_http.mjs';

const ASHBY_TIMEOUT_MS = 30_000;
const ASHBY_RETRIES = 2;
const ASHBY_BACKOFF_BASE_MS = 1_000;

// Annualization multipliers for different compensation intervals
const INTERVAL_MULTIPLIERS: Record<string, number> = {
  '1 HOUR': 2080,
  '1 DAY': 260,
  '1 WEEK': 52,
  '2 WEEK': 26,
  '0.5 MONTH': 24,
  '1 MONTH': 12,
  '2 MONTH': 6,
  '3 MONTH': 4,
  '6 MONTH': 2,
  '1 YEAR': 1,
};

export interface AshbySalary { min: number; max: number; currency: string; period: 'year' }

/** A non-negative finite number from a coerced API value, else null. */
function normalizeNum(v: unknown): number | null {
  if (v == null) return null;
  if (typeof v === 'string' && v.trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** One published salary component, annualized from its own interval; null when the interval is unknown or no amount is usable. */
function annualize(component: any, currencyField: string, defaultInterval: string | null): AshbySalary | null {
  // A tier component must state its own interval (no unit is invented); only the earlier flat shape defaulted to a year.
  const stated = typeof component?.interval === 'string' ? component.interval.trim() : '';
  const interval = stated || defaultInterval;
  if (!interval) return null;
  const multiplier = INTERVAL_MULTIPLIERS[interval];
  if (!multiplier) return null;
  const minValue = normalizeNum(component?.minValue);
  const maxValue = normalizeNum(component?.maxValue);
  if (minValue == null && maxValue == null) return null;
  const min = minValue != null ? minValue * multiplier : null;
  const max = maxValue != null ? maxValue * multiplier : null;
  const lo = (min ?? max) as number;
  const hi = (max ?? min) as number;
  const raw = component?.[currencyField];
  const currency = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  return { min: Math.min(lo, hi), max: Math.max(lo, hi), currency, period: 'year' };
}

/**
 * Parse compensation data from an Ashby job object into an ANNUAL structured salary
 * `{ min, max, currency, period: 'year' }` (the adapter's canonical output: every interval is annualized, so the period is explicit),
 * or null when the source publishes no usable salary.
 *
 * The live posting-api (includeCompensation=true) returns `compensation.compensationTiers[].components[]`; the component with
 * `compensationType: 'Salary'` carries `interval`, `currencyCode`, `minValue`, `maxValue`. Equity and bonus components are never salary.
 * When several Salary components are published (location tiers), they are used only if they agree on currency: the envelope of the
 * published amounts is returned. Mixed currencies are ambiguous, so nothing is returned. A tier component without its own interval is skipped (fail closed). The earlier flat shape
 * (`compensation.minValue/maxValue/interval/currency`) is still honoured, with its historical default of one year.
 */
export function parseCompensation(job: any): AshbySalary | null {
  const comp = job?.compensation;
  if (!comp) return null;
  if (Array.isArray(comp.compensationTiers)) {
    const found: AshbySalary[] = [];
    for (const tier of comp.compensationTiers) {
      for (const c of Array.isArray(tier?.components) ? tier.components : []) {
        if (c?.compensationType !== 'Salary') continue;
        const s = annualize(c, 'currencyCode', null);
        if (s) found.push(s);
      }
    }
    if (found.length === 0) return null;
    if (new Set(found.map((s) => s.currency)).size > 1) return null;
    return { min: Math.min(...found.map((s) => s.min)), max: Math.max(...found.map((s) => s.max)), currency: found[0].currency, period: 'year' };
  }
  return annualize(comp, 'currency', '1 YEAR');
}

const ALLOWED_ASHBY_HOSTS = new Set(['api.ashbyhq.com']);

function assertAshbyUrl(url: string) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`ashby: invalid URL: ${url}`);
  }
  if (parsed.protocol !== 'https:') throw new Error(`ashby: URL must use HTTPS: ${url}`);
  if (!ALLOWED_ASHBY_HOSTS.has(parsed.hostname))
    throw new Error(`ashby: untrusted hostname "${parsed.hostname}" — must be one of: ${[...ALLOWED_ASHBY_HOSTS].join(', ')}`);
  return url;
}

function resolveApiUrl(entry: any) {
  // Explicit api: wins — lets an entry keep a human-facing corporate
  // careers_url (e.g. https://openai.com/careers) while still pinning the
  // Ashby posting-api board (mirrors greenhouse's api: precedence).
  if (entry.api) {
    assertAshbyUrl(entry.api);
    return entry.api;
  }
  const url = entry.careers_url || '';
  const match = url.match(/jobs\.ashbyhq\.com\/([^/?#]+)/);
  if (!match) return null;
  return `https://api.ashbyhq.com/posting-api/job-board/${match[1]}?includeCompensation=true`;
}

// NaN-safe Date.parse — `|| undefined` would also coerce a valid epoch 0.
function toEpochMs(value: any) {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

// Build the full location string from primary + secondary locations.
// Ashby's posting-api puts extra hiring regions in `secondaryLocations[]`
// (each with a region label + a postalAddress). Using only `j.location` drops
// them, so an EU-eligible role whose PRIMARY label is e.g. "Canada" reads as
// Canada-only and gets wrongly removed by scan.mjs's location_filter. We fold
// in each secondary's region, locality, and country so the filter can match
// (e.g. "Europe", "Berlin", "Germany"). Deduped, joined with " · ".
function formatLocation(j: any) {
  const parts: string[] = [];
  if (typeof j.location === 'string' && j.location.trim()) parts.push(j.location.trim());
  if (Array.isArray(j.secondaryLocations)) {
    for (const s of j.secondaryLocations) {
      if (!s || typeof s !== 'object') continue;
      if (typeof s.location === 'string' && s.location.trim()) parts.push(s.location.trim());
      const pa = s.address && s.address.postalAddress;
      if (pa) {
        for (const k of ['addressLocality', 'addressCountry']) {
          if (typeof pa[k] === 'string' && pa[k].trim()) parts.push(pa[k].trim());
        }
      }
    }
  }
  return [...new Set(parts)].join(' · ');
}

export default {
  id: 'ashby',

  detect(entry: any) {
    try {
      const apiUrl = resolveApiUrl(entry);
      return apiUrl ? { url: apiUrl } : null;
    } catch {
      return null;
    }
  },

  async fetch(entry: any, ctx: any) {
    const apiUrl = resolveApiUrl(entry);
    if (!apiUrl) throw new Error(`ashby: cannot derive API URL for ${entry.name}`);
    assertAshbyUrl(apiUrl);
    // Shared retry rather than a local loop (#3072). The local one caught
    // EVERY error, so a board that is gone was asked three times: 404, 401 and
    // 410 each bought a second and third request that could only fail again.
    // withRetry stops on the first non-retryable status via isRetryableError,
    // and 22% of Ashby boards are permanently 404 (#2840) — re-probing those
    // is the traffic that provokes the single-host throttle in #2839.
    //
    // It also honours Ashby's own Retry-After on a 429, which the local
    // backoff discarded, while CLAMPING it so a misconfigured
    // `Retry-After: 86400` cannot stall a sweep.
    //
    // ASHBY_RETRIES is passed through as the policy, so the attempt budget is
    // unchanged — only which errors are worth spending it on. The longer
    // per-request timeout above still applies: it is the Ashby latency floor
    // this provider was given a bespoke timeout for, and it travels as `opts`.
    const json: any = (await fetchJsonWithRetry(
      ctx,
      apiUrl,
      { timeoutMs: ASHBY_TIMEOUT_MS, redirect: 'error' },
      // baseDelayMs is ashby's own 1000ms, not the shared 500ms default. The
      // longer backoff is deliberate here — see the header: Ashby rate-limits
      // repeated unauthenticated hits, and spacing requests out is why this
      // provider had a bespoke loop at all. Only WHICH errors are retried
      // changes; the timing is preserved.
      { retries: ASHBY_RETRIES, baseDelayMs: ASHBY_BACKOFF_BASE_MS },
    ));
    const jobs = Array.isArray(json?.jobs) ? json.jobs : [];
    return jobs.map((j: any) => ({
      title: j.title || '',
      url: j.jobUrl || '',
      company: entry.name,
      location: formatLocation(j),
      salary: parseCompensation(j),
      postedAt: toEpochMs(j.publishedAt),
      // The list response already carries the full description for every job (descriptionPlain / descriptionHtml):
      // no extra request. Taiga SCOPE Story #272 (Issue #253) — it used to be dropped here.
      ...(typeof j.descriptionPlain === 'string' && j.descriptionPlain.trim() ? { description: j.descriptionPlain.trim() } : {}),
    }));
  },
};
