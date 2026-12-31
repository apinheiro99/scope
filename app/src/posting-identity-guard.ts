// src/posting-identity-guard.ts — the identity guard between a retrieval result and Posting Enrichment.
// Taiga SCOPE Story #448 / Task #458 (Epic #267), Atlas ADR-0059.
//
// HTTP 200 is not proof. A provider job id proves WHICH PAGE was fetched, never that it is the posting SCOPE means
// (all 27 wrong LinkedIn pages of Issue #432 carry the requested id), so the title and company of the stored posting
// decide the pairing. The guard is pure: facts in, outcome plus evidence out. It writes nothing, merges nothing and
// opens no identity conflict; the retrieval URL and the stored URL are distinct inputs and neither is ever rewritten.
import { jobIdentity } from "./posting-identity.ts";

/** Said BEFORE judging content: none of these is a statement about the job's existence or identity. */
export type RetrievalStatus = "rate_limited" | "blocked" | "unavailable";
/** Said by the guard about a content-bearing response. */
export type GuardOutcome = "verified" | "mismatch" | "listing_or_expired" | "unverifiable";
export type IdentityOutcome = RetrievalStatus | GuardOutcome;

/** What the stored posting claims (stored/provenance URL, never the retrieval URL). */
export interface StoredPostingFacts {
  url: string;
  title: string | null;
  company: string | null;
}

/** Fields extracted from the retrieved document by the executor. */
export interface RetrievedPageFields {
  /** A schema.org JobPosting was present, or LinkedIn's public job markup. */
  structured: boolean;
  /** The JSON-LD JobPosting node itself, when present: what a declarative Strategy reads by jsonPath. */
  jobPosting?: Record<string, unknown> | null;
  /** JSON-LD `identifier`, when the page declares one. */
  identifier?: string | null;
  canonical?: string | null;
  /** JSON-LD title, `og:title`, `h1`, document title: every candidate the page offers for the job title. */
  titles: string[];
  company?: string | null;
  /** JSON-LD `datePosted` as YYYY-MM-DD. */
  postedAt?: string | null;
  /** JSON-LD `validThrough`, as published. */
  validThrough?: string | null;
  /** JSON-LD `jobLocation` as "locality, region, country", several joined by " · ". */
  location?: string | null;
  /** Visible text (only the head is read). */
  text?: string | null;
  textLength: number;
  descriptionLength: number;
  descriptionSource?: "json-ld" | "linkedin-markup" | "body-text" | null;
  /** The job description itself (capped), from the structured source; for `body-text` it is the page's text, not a description. */
  description?: string | null;
  /** The description section of the page, as structured text, when the page has a recognisable container; never judged by the guard. */
  section?: string | null;
}

export interface RetrievalResult {
  /** The URL requested; may be a derived public form of the stored URL (PO decision 2026-10-13). */
  retrievalUrl: string;
  finalUrl: string | null;
  httpStatus: number | null;
  /** The request itself failed (network error, timeout, client error). */
  failed?: boolean;
  /** The edge answered with a challenge (e.g. Cloudflare `cf-mitigated`). */
  challenged?: boolean;
  page: RetrievedPageFields | null;
}

export interface GuardEvidence {
  wantedKey: string | null;
  foundKey: string | null;
  idProof: boolean;
  titleState: "match" | "probable" | "mismatch" | "unknown" | "none";
  titleScore: number | null;
  companyMatch: boolean | null;
  descriptionLength: number;
  structured: boolean;
  reasons: string[];
}

export interface GuardResult {
  outcome: IdentityOutcome;
  /** True only for `verified`: the only outcome that may reach enrichment. */
  accepted: boolean;
  evidence: GuardEvidence;
}

export const TITLE_MATCH_MIN = 0.75;
export const TITLE_PROBABLE_MIN = 0.4;
export const DESCRIPTION_MIN_CHARS = 200;
export const BODY_TEXT_MIN_CHARS = 800;

const COMPANY_STOP = new Set(["inc", "llc", "corp", "corporation", "co", "company", "ltd", "the", "and", "of", "a", "an", "for", "in", "at", "to", "us", "usa", "group", "holdings", "technologies", "technology"]);
const tokens = (s: string | null | undefined, stop = false): string[] =>
  String(s ?? "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9+#.\s]/g, " ").split(/\s+/).filter((t) => t && !(stop && COMPANY_STOP.has(t)));
const containment = (a: string, b: string): number => {
  const A = tokens(a);
  const B = new Set(tokens(b));
  return A.length === 0 ? 0 : A.filter((t) => B.has(t)).length / A.length;
};

/** A stored title that names nothing (an e-mail source label or a placeholder) can neither confirm nor contradict. */
export function storedTitleUsable(title: string | null | undefined): boolean {
  const t = String(title ?? "").trim();
  return t !== "" && !/^source:/i.test(t) && !/^(unknown|untitled|n\/a)$/i.test(t);
}

/** A stored title that is a "<role>, <city>, <ST>" list label (an e-mail row's headline), recognizably not a job title on its own. */
export function isLocationListLabel(title: string | null | undefined): boolean {
  return /,\s*[A-Z]{2}\s*$/.test(String(title ?? "").trim());
}

/**
 * The job id a URL carries, in the forms the guard can prove. `jobIdentity` is the one source for the providers it
 * knows; the two forms below are guard-only because adding them to `jobIdentity` would change dedup keys (never by
 * assumption): a slugged JobLeads URL (`/job/<slug>--<id>`) and a Greenhouse-embedded company page (`?gh_jid=`).
 */
export function retrievalIdKey(url: string | null | undefined): string | null {
  if (!url) return null;
  const known = jobIdentity(url)?.key;
  if (known) return known;
  try {
    const u = new URL(url.trim());
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    let m: RegExpMatchArray | null;
    if ((host === "jobleads.com" || host.endsWith(".jobleads.com")) && (m = u.pathname.match(/--([0-9a-z]{20,})\/?$/i))) return `jobleads:${m[1].toLowerCase()}`;
    const gh = u.searchParams.get("gh_jid");
    if (gh && /^\d+$/.test(gh)) return `gh_jid:${host}:${gh}`;
  } catch {
    // not a URL: no id
  }
  return null;
}

const EXPIRED_URL_RE = /expired_jd_redirect|[?&]trk=expired/i;
// An unambiguous, provider-written statement that this very job is gone (JPMC/Oracle: "This job is no longer available").
// It is its own reason so that evidence strength is queryable; the broader pattern below stays a weaker, repeated-read signal.
const EXPLICIT_EXPIRED_TEXT_RE = /this (job|position|posting|requisition)( posting)? (is|has been) no longer available|this job (has )?expired|no longer accepting applications/i;
const EXPIRED_TEXT_RE = /no longer accepting applications|this job (is no longer|has expired)|job (posting )?(has )?(expired|closed)|position has been filled/i;
// A rendered "not found" page (Workday answers 200 with a shell that says so): a statement about the URL, handled exactly like HTTP 404.
const NOT_FOUND_TEXT_RE = /the page you are looking for (doesn'?t|does not) exist/i;
const CHALLENGE_TITLE_RE = /just a moment|attention required|access denied|verify you are human|are you a robot|security check/i;
const LOGIN_URL_RE = /\/uas\/login|\/login|authwall|\/checkpoint\/|\/signin|\/sign-in/i;
const LOGIN_TITLE_RE = /^(sign in|log in|login)\b|sign in \| linkedin/i;
const GATE_URL_RE = /captcha/i;

const emptyEvidence = (reasons: string[], over: Partial<GuardEvidence> = {}): GuardEvidence => ({
  wantedKey: null, foundKey: null, idProof: false, titleState: "unknown", titleScore: null, companyMatch: null, descriptionLength: 0, structured: false, reasons, ...over,
});
const result = (outcome: IdentityOutcome, evidence: GuardEvidence): GuardResult => ({ outcome, accepted: outcome === "verified", evidence });

/** Retrieval-level status, decided before any content judgement; null when the response carries content to judge. */
function retrievalStatus(r: RetrievalResult): { status: RetrievalStatus | "listing_or_expired"; reason: string } | null {
  const page = r.page;
  const docTitle = (page?.titles ?? []).join(" | ").toLowerCase();
  const structured = Boolean(page?.structured);
  if (r.failed) return { status: "unavailable", reason: "request_failed" };
  // A transport/WAF challenge is more specific evidence than the HTTP status it happens to use (Cloudflare may answer 429).
  // Treat the explicit challenge as access blocking so the existing retrieval ladder can try its next rung; a plain 429 remains rate limiting.
  if (r.challenged) return { status: "blocked", reason: "challenge" };
  if (r.httpStatus === 429 || /too many requests/.test(docTitle)) return { status: "rate_limited", reason: "http_429" };
  if (r.finalUrl && EXPIRED_URL_RE.test(r.finalUrl)) return { status: "listing_or_expired", reason: "expired_redirect" };
  // A date without a time stays valid through that whole day.
  const validThrough = page?.validThrough ? Date.parse(page.validThrough.length === 10 ? `${page.validThrough}T23:59:59Z` : page.validThrough) : NaN;
  if (validThrough < Date.now()) return { status: "listing_or_expired", reason: "expired_valid_through" };
  if (!structured) {
    if (r.challenged || CHALLENGE_TITLE_RE.test(docTitle)) return { status: "blocked", reason: "challenge" };
    if ((r.finalUrl && LOGIN_URL_RE.test(r.finalUrl)) || LOGIN_TITLE_RE.test(docTitle) || r.httpStatus === 401) return { status: "blocked", reason: "login_wall" };
  }
  if (r.finalUrl && GATE_URL_RE.test(new URL(r.finalUrl, "https://base.invalid").pathname)) return { status: "blocked", reason: "gate_redirect" };
  if (r.httpStatus === 403) return { status: "blocked", reason: "http_403" };
  if (page && !structured && EXPLICIT_EXPIRED_TEXT_RE.test((page.text ?? "").slice(0, 3000))) return { status: "listing_or_expired", reason: "expired_text_explicit" };
  if (page && !structured && EXPIRED_TEXT_RE.test((page.text ?? "").slice(0, 3000))) return { status: "listing_or_expired", reason: "expired_text" };
  if (page && !structured && NOT_FOUND_TEXT_RE.test((page.text ?? "").slice(0, 3000))) return { status: "unavailable", reason: "http_404" };
  if (r.httpStatus != null && r.httpStatus >= 400) return { status: "unavailable", reason: `http_${r.httpStatus}` };
  if (!page || (page.titles.length === 0 && page.descriptionLength === 0)) return { status: "unavailable", reason: "empty_document" };
  return null;
}

/** True when the stored company is, once separators are dropped, a part of the link's own host (a board/tenant slug). */
export function hostMentionsCompany(url: string | null | undefined, company: string | null | undefined): boolean {
  const c = (company ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (c.length < 3 || !url) return false;
  try {
    const labels = new URL(url).hostname.toLowerCase().split(".").filter((l) => !["www", "com", "org", "net", "io", "co", "ai", "us", "uk"].includes(l));
    return labels.some((l) => l.replace(/[^a-z0-9]+/g, "").includes(c) || (l.replace(/[^a-z0-9]+/g, "").length >= 3 && c.includes(l.replace(/[^a-z0-9]+/g, ""))));
  } catch {
    return false;
  }
}

/** Judges one retrieval result against the stored posting. See ADR-0059 for the rule and its evidence. */
export function verifyRetrievedContent(posting: StoredPostingFacts, retrieval: RetrievalResult): GuardResult {
  const early = retrievalStatus(retrieval);
  if (early) return result(early.status, emptyEvidence([early.reason], { structured: Boolean(retrieval.page?.structured) }));
  const page = retrieval.page!;

  const wantedKey = retrievalIdKey(retrieval.retrievalUrl) ?? retrievalIdKey(posting.url);
  const identifierKey = page.identifier && wantedKey?.startsWith("jobleads:") && String(page.identifier).toLowerCase() === wantedKey.slice("jobleads:".length) ? wantedKey : null;
  const foundKey = retrievalIdKey(retrieval.finalUrl) ?? retrievalIdKey(page.canonical) ?? identifierKey;
  const idProof = wantedKey != null && foundKey === wantedKey;

  const usable = storedTitleUsable(posting.title);
  let titleScore: number | null = null;
  if (usable && page.titles.length > 0) {
    titleScore = Math.max(...page.titles.map((c) => Math.max(containment(posting.title!, c), containment(c, posting.title!) * 0.9)));
    // A body-text page may show the title only in the rendered text.
    if (page.descriptionSource === "body-text" && titleScore < TITLE_MATCH_MIN) titleScore = Math.max(titleScore, containment(posting.title!, (page.text ?? "").slice(0, 4000)));
  }
  const titleState: GuardEvidence["titleState"] = !usable ? "unknown" : titleScore == null ? "none" : titleScore >= TITLE_MATCH_MIN ? "match" : titleScore >= TITLE_PROBABLE_MIN ? "probable" : "mismatch";

  // A stored company that is the board's own token (jci on jci.wd5.myworkdayjobs.com, bcbst, a careers-<company>.icims.com
  // portal) is a slug, not a name: it cannot be compared with the page's company, so it neither matches nor contradicts.
  // The title and the job id still have to prove the posting (this never lets a page verify on the company alone).
  const hostSlug = hostMentionsCompany(retrieval.retrievalUrl || posting.url, posting.company);
  const companyTokens = hostSlug ? [] : tokens(posting.company, true);
  let companyMatch: boolean | null = null;
  if (companyTokens.length > 0) {
    const hay = new Set(tokens([page.company, ...page.titles, (page.text ?? "").slice(0, 2500)].filter(Boolean).join(" ")));
    companyMatch = companyTokens.some((t) => hay.has(t));
  }

  const hasDescription = page.descriptionLength >= DESCRIPTION_MIN_CHARS && (page.descriptionSource !== "body-text" || page.textLength >= BODY_TEXT_MIN_CHARS);
  const evidence = (reasons: string[]): GuardEvidence => ({
    wantedKey, foundKey, idProof, titleState, titleScore: titleScore == null ? null : Number(titleScore.toFixed(2)), companyMatch,
    descriptionLength: page.descriptionLength, structured: page.structured, reasons,
  });

  // Another job's id on the final page.
  if (wantedKey && foundKey && foundKey !== wantedKey) {
    return page.structured ? result("mismatch", evidence(["other_job_id"])) : result("listing_or_expired", evidence(["other_job_id_without_job_page"]));
  }
  if (titleState === "unknown") return result("unverifiable", evidence(["stored_title_unusable"]));
  // Issue #658: a JobLeads e-mail row stores the list label ("Manager, New York, NY"), not the job title. When the JobLeads job id is
  // proven on a structured job page, that label cannot contradict the page. This is NOT a general title relaxation: any other
  // provider, a stored title that is not a location label, a missing id proof or an unstructured page keeps the mismatch below, and the
  // company check further down still applies. The stored title itself is only rewritten by the evidence-gated reconciliation (retrieval-recheck).
  const jobLeadsListLabel = titleState === "mismatch" && page.structured && idProof && Boolean(wantedKey?.startsWith("jobleads:")) && isLocationListLabel(posting.title);
  if (titleState === "mismatch" && !jobLeadsListLabel) {
    return page.structured ? result("mismatch", evidence(["title_contradicts"])) : result("listing_or_expired", evidence(["no_job_page"]));
  }
  if (!hasDescription) return result("unverifiable", evidence(["description_too_short"]));
  if (wantedKey && !idProof) {
    // The requested id is not on the page. A page that does show the title and company is a job page that cannot be tied to the id.
    return titleState === "match" && companyMatch !== false ? result("unverifiable", evidence(["id_not_echoed"])) : result("listing_or_expired", evidence(["id_absent"]));
  }
  // A strong mismatch is evidence from a structured job page. Body text of a generic careers/listing shell that merely fails the
  // company token check (Issue #863) is no job page at all: same weaker outcome as an unstructured title contradiction above.
  if (companyMatch === false && titleState !== "match") {
    return page.structured ? result("mismatch", evidence(["company_contradicts"])) : result("listing_or_expired", evidence(["no_job_page"]));
  }
  // LinkedIn names the hiring company in the job card itself. An id-proven card that names another company contradicts the
  // stored one even when the title overlaps by tokens (a recycled/misrouted alert id): never "company not found".
  if (companyMatch === false && idProof && page.descriptionSource === "linkedin-markup" && page.company) return result("mismatch", evidence(["company_contradicts"]));
  if (jobLeadsListLabel && companyMatch !== false) return result("verified", evidence(["id_proof", "title_list_label"]));
  if (titleState === "match" && companyMatch !== false) return result("verified", evidence(idProof ? ["id_proof", "title_match"] : ["title_match"]));
  return result("unverifiable", evidence([titleState === "probable" ? "title_only_probable" : titleState === "none" ? "no_title_on_page" : "company_not_found"]));
}
