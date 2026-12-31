// src/posting-identity.ts — the ONE place that says what a posting URL means.
// Taiga SCOPE Story #194 / Task #220-#221 (Epic #186), ADR-0047, ADR-0013.
//
// Before this module the same question ("is this the same posting?") was answered by four URL
// functions that disagree (survey section B), measured on a copy of the live database in Task #220:
//   - Gmail `canonicalizeUrl` (persisted `canonical_url` of every e-mail candidate),
//   - scan `normalizeUrlForDedup` (scan-history comparison key: lowercases the path),
//   - tracker `src/postings/url-key.mjs` (forces https, collapses placeholder rows to ''),
//   - ranking `rank-active-pool.mjs` (strips EVERY query string: merges gh_jid postings; Issue filed).
// This module owns the first two, which decide what gets persisted and what a collector filters; the
// tracker key stays in `src/postings/url-key.mjs` (working .mjs, other consumer) and the ranking key is a defect
// reported to Opportunity Ranking, not copied here.
//
// UNDER-STRIP ON PURPOSE (same rule as src/postings/url-key.mjs): over-normalizing merges two different postings
// silently, under-normalizing leaves a visible duplicate. Hence a denylist of KNOWN tracking names,
// never "strip everything", and no key derived from title or company.

// Query-string params that are purely tracking/analytics noise on job board and aggregator links.
// Job boards that encode real identity in the query string (?gh_jid=, ?req=) must not be touched.
const TRACKING_PARAM_RE =
  /^(utm_[a-z]+|kuuid|rsemailid|search_id|vector_distance|job_rank|saved_search_email_id|view|content|m|u|t|trk|trkEmail|lipi|midToken|midSig|refId|eid|otpToken|origin|originToLandingJobPostings|trackingId)$/i;

/**
 * The persisted form of a posting URL (`posting_sources.canonical_url`):
 * known tracking params and the fragment dropped, host lowercased, one trailing slash dropped. Case of the
 * path and of the remaining query values is kept because it can be identity-bearing. Unparsable input comes
 * back unchanged, so a bad row never turns into a shared key.
 */
export function canonicalizePostingUrl(url: string): string {
  try {
    // A markdown strike-through leftover of the retired pipeline.md (`~~https://...~~`) is not part of the URL (Issue #245).
    const u = new URL(url.trim().replace(/^~~/, "").replace(/~~$/, ""));
    const kept = [...u.searchParams.entries()].filter(([k]) => !TRACKING_PARAM_RE.test(k));
    u.search = "";
    for (const [k, v] of kept) u.searchParams.append(k, v);
    u.hash = "";
    u.hostname = u.hostname.toLowerCase();
    let s = u.toString();
    if (s.endsWith("/") && u.pathname !== "/") s = s.slice(0, -1);
    return s;
  } catch {
    return url;
  }
}

// Query params that carry no identity information for a job posting. An allowlist on purpose: several
// ATSes key the posting off a query param (Greenhouse's `gh_jid`), so a blanket strip would collapse
// distinct roles.
const SCAN_HISTORY_STRIP_PARAMS = new Set([
  "language", "lang", "locale",
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
  "ref", "src", "source", "gh_src", "lever-origin", "lever-source",
  "rltr", // StepStone: regenerated per request, so one posting returns as new every scan
]);

/**
 * The COMPARISON key of the scan history (never persisted, never displayed): strips cosmetic params,
 * drops the fragment and trailing slashes, lowercases scheme, host and path. The path is lowercased
 * because scan.ts and scan-ats-full.ts can independently produce different casing for the identical
 * posting (a Workday tenant segment), and a case-sensitive key would queue the same role twice. It is a
 * different question from `canonicalizePostingUrl` (what to store) and is kept apart on purpose: using it
 * as the stored form would rewrite 2,181 of the 5,117 live canonical URLs (Task #220 measurement).
 * Falls back to the raw string for a malformed URL.
 */
export function scanHistoryKey(url: string): string {
  if (typeof url !== "string" || !url) return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  for (const param of Array.from(parsed.searchParams.keys())) {
    if (SCAN_HISTORY_STRIP_PARAMS.has(param.toLowerCase())) parsed.searchParams.delete(param);
  }
  parsed.hash = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/, "").toLowerCase() || "/";
  return parsed.toString();
}

// ---------------------------------------------------------------------------
// Job identity (Taiga SCOPE Story #271): the same requisition reached through another URL form.
// ---------------------------------------------------------------------------

/**
 * A posting URL's identity when the URL itself PROVES which job it is: `key` equals for two URLs of one job, `like`
 * is a SQL LIKE pattern that finds stored URLs that may carry the same key (pre-filter only; callers verify with
 * `jobIdentity(stored).key === key`, so a wildcard can never merge by accident).
 *
 * Only forms verified on the live data are recognised, and each key holds every part that makes the job a different
 * opportunity: a Workday requisition is per tenant and requisition id (the location segment is NOT part of it: one
 * requisition published for two locations is one opportunity, Issue #355), a Greenhouse job is per board slug and id.
 * Never title, never company, never both: those are facts of a posting, not its identity (the 351 title+company groups
 * on the live DB are mostly distinct requisitions). A key alone is not a license to merge for Workday: callers also
 * check `workdayTitlesCompatible`, and a material conflict is an identity conflict, never an automatic merge.
 */
export interface JobIdentity {
  key: string;
  like: string;
}

// Workday ends a job path with `_<requisition>` and, for a requisition posted more than once, a one-digit instance
// suffix (`_R94615` / `_R94615-1`). A longer or zero-padded tail (`_R2026-0123`) belongs to the requisition id itself,
// so only `-1`..`-9` is treated as the instance suffix.
const WORKDAY_JOB_RE = /\/job\/([^/]+)\/(?:[^/]*?)_([A-Za-z]*-?\d[\w-]*?)(?:-[1-9])?$/i;

export function jobIdentity(url: string): JobIdentity | null {
  let u: URL;
  try {
    u = new URL(url.trim().replace(/^~~/, "").replace(/~~$/, ""));
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const path = u.pathname;
  let m: RegExpMatchArray | null;
  if ((host === "greenhouse.io" || host.endsWith(".greenhouse.io")) && (m = path.match(/^\/([^/]+)\/jobs\/(\d+)/))) {
    return { key: `greenhouse:${m[1].toLowerCase()}:${m[2]}`, like: `%greenhouse.io/${m[1]}/jobs/${m[2]}%` };
  }
  if (host === "jobs.ashbyhq.com" && (m = path.match(/^\/([^/]+)\/([0-9a-f-]{36})/i))) {
    return { key: `ashby:${m[1].toLowerCase()}:${m[2].toLowerCase()}`, like: `%ashbyhq.com/${m[1]}/${m[2]}%` };
  }
  if ((host === "jobs.lever.co" || host === "jobs.eu.lever.co") && (m = path.match(/^\/([^/]+)\/([0-9a-f-]{36})/i))) {
    return { key: `lever:${m[1].toLowerCase()}:${m[2].toLowerCase()}`, like: `%lever.co/${m[1]}/${m[2]}%` };
  }
  if (host.endsWith(".myworkdayjobs.com") && (m = path.match(WORKDAY_JOB_RE))) {
    return { key: `workday:${host.split(".")[0]}:${m[2].toUpperCase()}`, like: `%${host}/%${m[2]}%` };
  }
  if ((host === "linkedin.com" || host.endsWith(".linkedin.com")) && (m = path.match(/\/jobs\/view\/(?:[^/]*-)?(\d{6,})/))) {
    return { key: `linkedin:${m[1]}`, like: `%linkedin.com/%jobs/view/%${m[1]}%` };
  }
  // The other query params (pos, guid, cb, ...) change in every e-mail; `jobListingId` alone names the listing.
  const listingId = u.searchParams.get("jobListingId");
  if ((host === "glassdoor.com" || host.endsWith(".glassdoor.com")) && listingId && /^\d+$/.test(listingId)) {
    return { key: `glassdoor:${listingId}`, like: `%glassdoor.com/%jobListingId=${listingId}%` };
  }
  if ((host === "jobleads.com" || host.endsWith(".jobleads.com")) && (m = path.match(/\/job\/([0-9a-z]{20,})/i))) {
    return { key: `jobleads:${m[1].toLowerCase()}`, like: `%jobleads.com/%${m[1]}%` };
  }
  if (host === "amazon.jobs" && (m = path.match(/\/jobs\/(\d+)/))) {
    return { key: `amazon:${m[1]}`, like: `%amazon.jobs/%/jobs/${m[1]}%` };
  }
  if (host.endsWith(".icims.com") && (m = path.match(/\/jobs\/(\d+)/))) {
    return { key: `icims:${host}:${m[1]}`, like: `%${host}/jobs/${m[1]}%` };
  }
  const adpJob = u.searchParams.get("jobId"), adpClient = u.searchParams.get("cid");
  if (host === "workforcenow.adp.com" && adpJob && adpClient) {
    return { key: `adp:${adpClient.toLowerCase()}:${adpJob}`, like: `%workforcenow.adp.com/%jobId=${adpJob}%` };
  }
  const opportunity = u.searchParams.get("opportunityId");
  if ((host.endsWith(".ultipro.com") || host.endsWith(".ukg.net")) && opportunity && (m = path.match(/^\/([^/]+)\/JobBoard\//i))) {
    return { key: `ukg:${m[1].toLowerCase()}:${opportunity.toLowerCase()}`, like: `%/JobBoard/%opportunityId=${opportunity}%` };
  }
  if (host === "jobs.dayforcehcm.com" && (m = path.match(/^\/(?:[a-z]{2}-[A-Z]{2}\/)?([^/]+)\/[^/]+\/jobs\/(\d+)/))) {
    return { key: `dayforce:${m[1].toLowerCase()}:${m[2]}`, like: `%jobs.dayforcehcm.com/%${m[1]}/%/jobs/${m[2]}%` };
  }
  return null;
}

/** True when `key` is a Workday job identity (the only provider whose identity key needs a title guard). */
export const isWorkdayIdentityKey = (key: string): boolean => key.startsWith("workday:");

const normalizeTitle = (t: string | null | undefined): string => (t ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * Two titles of ONE job identity are compatible when they are the same words (case, punctuation and spacing aside), or
 * when either one is unknown (nothing to contradict). Anything else is a material conflict: the identity matched but the
 * roles are named differently, so a human decides (identity conflict, never an automatic merge).
 */
export function titlesCompatible(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = normalizeTitle(a);
  const y = normalizeTitle(b);
  return x === "" || y === "" || x === y;
}

/** Workday's name for the same rule (Issue #355); kept so its callers read as before. */
export const workdayTitlesCompatible = titlesCompatible;

/** The provider part of an identity key (`icims:host:123` -> `icims`). */
export const identityProvider = (key: string): string => key.split(":", 1)[0];

/**
 * Identity keys whose title conflict is PRESERVED as persistent state (Story #382): the incoming posting is created as its
 * own opportunity and the pair is recorded as an identity conflict. iCIMS only: its job id is shared by listings whose titles
 * differ. Workday keeps its own report-only rule above; widening this to other providers is a product decision, because
 * an e-mail title and a page title of one job routinely differ.
 */
export const keepsBothOnTitleConflict = (key: string): boolean => identityProvider(key) === "icims";
