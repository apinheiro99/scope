// src/extraction-adapters/gmail-generic.ts — the generic Opportunity Extraction adapter for Email
// Intake envelopes (kind `email`). Taiga SCOPE Story #193 / Task #218, Epic #186, ADR-0046.
//
// It started as the legacy Gmail heuristics moved here bug-compatible (Story #193). Story #269
// (Issues #179, #180, #244) changed three of them on purpose: each link takes the company/title/location
// of its OWN digest block (digest-blocks.ts) instead of the e-mail subject's guess, the 5-link cap is
// gone (a high safety bound that is reported, never silent), and non-job links (alert management,
// search pages, unsubscribe) never count as jobs. Issue #178 (opaque tracking links) is Story #270.
// The adapter returns zero/N opportunities with
// per-link position and per-field reliability; it never writes and, since Story #194, it no longer
// resolves links either: link resolution, canonicalization, the URL-slug title fallback and
// persistence belong to Posting Enrichment (src/link-resolution.ts, src/posting-identity.ts).
import type { IntakeError } from "../intake-queue-store.ts";
import { parseEmailEnvelope } from "../email-intake-envelope.ts";
import type { ExtractedField, ExtractedOpportunity, ExtractionAdapter, ExtractionInput, ExtractionOutput } from "../opportunity-extraction.ts";
import { EXTRACTION_STAGE } from "../opportunity-extraction.ts";
import { parseViewJobBlocks, stripSalaryTail } from "./digest-blocks.ts";
import { canonicalizePostingUrl } from "../posting-identity.ts";

const JOB_DOMAIN_HINTS = [
  "linkedin.com/jobs", "linkedin.com/comm/jobs",
  "glassdoor.com/job", "glassdoor.com/partner",
  "ziprecruiter.com/jobs", "ziprecruiter.com/c/",
  "boards.greenhouse.io", "job-boards.greenhouse.io",
  "jobs.lever.co", "jobs.ashbyhq.com",
  "myworkdayjobs.com", ".icims.com",
  "amazon.jobs", "usajobs.gov",
  // kochdavisjobs.com is deliberately absent: the source is retired (Taiga Issue #443), its links are per-email captcha gates.
  "monster.com/job", "dice.com/job-detail/",
  "nexteraenergy.com/careers", "careers.nexteraenergy.com",
  "higheredjobs.com", "academicjobsonline.org",
];
const JOB_PATH_HINTS = /\/(jobs?|careers?|vacanc(y|ies)|posting|req|opportunit(y|ies))\//i;

const AUTOMATED_SENDER_HINTS = ["noreply", "no-reply", "notifications@", "alerts@", "jobs-noreply", "jobalerts"];
const UNSUBSCRIBE_HINT = /unsubscribe/i;

export function isDenylisted(subject: string, body: string, denylistKeywords: string[]): string | null {
  const haystack = (subject + " " + body.slice(0, 1000)).toLowerCase();
  for (const kw of denylistKeywords) {
    if (haystack.includes(kw.toLowerCase())) return kw;
  }
  return null;
}

export function classifyMessageType(fromHeader: string, body: string): string {
  const lowFrom = fromHeader.toLowerCase();
  if (AUTOMATED_SENDER_HINTS.some((hint) => lowFrom.includes(hint))) return "alert";
  if (UNSUBSCRIBE_HINT.test(body)) return "alert";
  if (body.length < 1500 && /^\s*(hi|hello|hey|dear)\b/i.test(body)) return "recruiter_direct";
  return "unknown";
}

// Pages of a job-board domain that are NOT a job: alert management, search results, preferences, unsubscribe.
// They match the domain/path hints above, so they are excluded explicitly (Issue #247 produced empty
// postings from LinkedIn search pages; an unsubscribe link must never reach the link resolver).
const NON_JOB_LINK_RE =
  /\/jobs\/(alerts|search|search-results|jam|collections|recommended)\b|\/(premium|mypreferences|help|feed|messaging|mynetwork|notifications|newsletters|series-notifications)\b|unsubscribe|emailunsub|manage-email|forgot-password|job-alert-email-batch|\/uas\/login/i;

export function isNonJobLink(url: string): boolean {
  return NON_JOB_LINK_RE.test(url);
}

export function looksJobShaped(url: string): boolean {
  const low = url.toLowerCase();
  if (isNonJobLink(low)) return false;
  if (JOB_DOMAIN_HINTS.some((hint) => low.includes(hint))) return true;
  return JOB_PATH_HINTS.test(low);
}

/**
 * A LinkedIn Recruiter InMail pitches one job and its only way in is the message thread: the thread link is the
 * opportunity and the subject is its title. LinkedIn marks these e-mails `hire_inmail` in their tracking queries;
 * ordinary "X messaged you" notifications do not carry the mark.
 */
export function recruiterInmailThread(fromHeader: string, links: string[]): string | null {
  if (!/@([a-z0-9-]+\.)*linkedin\.com\b/i.test(fromHeader) || !links.some((l) => l.includes("hire_inmail"))) return null;
  return links.find((l) => /^https:\/\/www\.linkedin\.com\/messaging\/thread\//i.test(l)) ?? null;
}

// Aggregator digest subjects ("Today's top job match for you — ...",
// "There are 5 new jobs matching your saved search for August 14: ...")
// carry no real company name and would otherwise be mis-split by the
// generic "Company - Title" pattern below (the whole digest preamble gets
// swallowed as "company"). Recognize these and refuse to guess a company —
// empty is honest, a fabricated one is not.
const DIGEST_SUBJECT_RE =
  /^(today'?s?\s+top\s+job\s+match|there\s+are\s+\d+\s+new\s+jobs?\s+matching|new\s+jobs?\s+matching\s+your\s+search|jobs?\s+recommended\s+for\s+you)\b/i;

export function guessCompanyTitle(subject: string): [string, string] {
  const trimmed = subject.trim();
  if (DIGEST_SUBJECT_RE.test(trimmed)) {
    // Evidence in the subject is a digest wrapper, not "Company - Title" —
    // if it carries a trailing ": {title}" or "— {title}", that part is
    // still real signal for the title (no company can be inferred).
    const m = trimmed.match(/[:—-]\s*([^:—-]+)$/);
    return ["", m ? m[1].trim() : ""];
  }
  const patterns = [/^(?<title>.+?)\s+at\s+(?<company>.+)$/, /^(?<company>.+?)\s*[-:|]\s*(?<title>.+)$/];
  for (const pattern of patterns) {
    const m = trimmed.match(pattern);
    if (m?.groups) {
      const title = m.groups.title.trim();
      // "Senior Backend Engineer, Meta: up to $247K/year" / "... : source: JobLeads": the salary or source tail is
      // not part of the company, and a "source:" fragment is never a title.
      if (/^source:/i.test(title)) return ["", ""];
      return [stripSalaryTail(m.groups.company.trim()), title];
    }
  }
  return ["", ""];
}

// Fallback title extraction from a job URL's own path, when the subject
// carried no usable evidence (see guessCompanyTitle above). Several
// aggregators (JobLeads among them) encode a readable title slug in the
// path itself: /us/job/{title-slug}--{location-slug}--{id}. This is
// evidence present in the URL, not a fabrication — company is deliberately
// NOT guessed this way since it is not reliably present in the path.
export function guessTitleFromUrl(url: string): string {
  try {
    const { pathname } = new URL(url);
    const m = pathname.match(/\/job\/([a-z0-9-]+)--[a-z0-9-]+--[a-f0-9]{16,}$/i);
    if (!m) return "";
    const slug = m[1].replace(/--+$/, "");
    const words = slug.split("-").filter(Boolean);
    if (!words.length) return "";
    return words.map((w) => (w.length <= 3 ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1))).join(" ");
  } catch {
    return "";
  }
}

export function normalizeKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/**
 * Safety bound on the job links one message can yield (Issue #180: the legacy cap of 5 silently dropped the
 * rest; the largest real digest carries 42). A message above it is still processed up to the bound and ends
 * `partial` with `link_cap_truncated`, so the loss is on the item, never silent.
 */
export const EMAIL_JOB_LINK_LIMIT = 200;

export const GMAIL_GENERIC_ADAPTER_ID = "gmail-generic@1";

/** Link-level facts beyond company/title; resolution itself is Posting Enrichment's duty. */
export interface EmailLinkDetail {
  location?: ExtractedField;
  /** Provider-scoped identity for a listing whose link cannot identify it (see digest-row-adapters.ts). */
  identityKey?: string;
  /** False when the link is a tracking/gate link that must never be requested; it is kept as collected. */
  resolveLink?: false;
}

/** Item-level facts the legacy audit lines carry. */
export interface EmailItemContext {
  messageId: string;
  messageType?: string;
  /** Job-shaped links in the message, before the cap (the opportunities carry the first ones only). */
  jobLinksFound?: number;
}

export interface GmailGenericOptions {
  denylistKeywords: string[];
}

const field = (value: string, source: string): ExtractedField =>
  ({ value, reliability: value ? "heuristic" : "absent", source: value ? source : "none" });

/** A value read from the link's own digest block is a collected fact, not a guess. */
const blockField = (value: string, layout: string): ExtractedField =>
  ({ value, reliability: value ? "verbatim" : "absent", source: value ? `digest-block:${layout}` : "none" });

export function createGmailGenericAdapter(opts: GmailGenericOptions): ExtractionAdapter<EmailLinkDetail, EmailItemContext> {
  return {
    id: GMAIL_GENERIC_ADAPTER_ID,
    sourceKind: "email",
    async extract(input: ExtractionInput): Promise<ExtractionOutput<EmailLinkDetail, EmailItemContext>> {
      const env = parseEmailEnvelope(input);
      const { messageId, subject, from: fromHeader, bodyText } = env;
      const base = { adapterId: GMAIL_GENERIC_ADAPTER_ID, opportunities: [] as ExtractedOpportunity<EmailLinkDetail>[], context: { messageId } };

      const hit = isDenylisted(subject, bodyText, opts.denylistKeywords);
      if (hit) {
        return { ...base, status: "success", extractionStatus: "unrecognized", rejection: { decision: "rejected_lifecycle_correspondence", detail: { matched_denylist_term: hit } } };
      }

      const messageType = classifyMessageType(fromHeader, bodyText);
      // A digest prints the same job several times (title link, company link, button), each with its own tracking
      // query: those are ONE opportunity. The occurrence that sits in a recognised block is the one kept.
      const blocks = parseViewJobBlocks(bodyText);
      const byJob = new Map<string, string>();
      for (const u of env.links.filter((x) => looksJobShaped(x))) {
        const key = canonicalizePostingUrl(u);
        const kept = byJob.get(key);
        if (kept === undefined || (!blocks.has(kept) && blocks.has(u))) byJob.set(key, u);
      }
      const jobLinks = [...byJob.values()];
      const context = { messageId, messageType, jobLinksFound: jobLinks.length };
      const inmail = jobLinks.length ? null : recruiterInmailThread(fromHeader, env.links);
      if (inmail) {
        const opportunity: ExtractedOpportunity<EmailLinkDetail> = {
          linkIndex: 0, link: inmail,
          company: field("", "subject"),
          title: field(subject.trim(), "subject"),
          detail: { resolveLink: false },
        };
        return { ...base, opportunities: [opportunity], context: { ...context, jobLinksFound: 1 }, status: "success", extractionStatus: "ok" };
      }
      if (!jobLinks.length) {
        return { ...base, context, status: "success", extractionStatus: "unrecognized", rejection: { decision: "rejected_no_job_link" } };
      }

      // A digest carries one block per job: the block's values are verbatim for THAT link. The subject describes the
      // message, so it only speaks for a link when the message holds a single job link (Issue #179).
      const [subjCompany, subjTitle] = jobLinks.length === 1 ? guessCompanyTitle(subject) : ["", ""];
      const opportunities: ExtractedOpportunity<EmailLinkDetail>[] = [];
      for (const [linkIndex, rawUrl] of jobLinks.slice(0, EMAIL_JOB_LINK_LIMIT).entries()) {
        const block = blocks.get(rawUrl);
        opportunities.push(block
          ? {
              linkIndex, link: rawUrl,
              company: blockField(block.company, block.layout),
              title: blockField(block.title, block.layout),
              detail: { location: blockField(block.location, block.layout) },
            }
          : {
              linkIndex, link: rawUrl,
              company: field(subjCompany, "subject"),
              // Without a subject title the URL-slug fallback needs the RESOLVED URL, so Enrichment completes it.
              title: field(subjTitle, "subject"),
              detail: {},
            });
      }

      // Nothing is dropped silently: a message the rules only partly used says so on its queue item.
      let error: IntakeError | undefined;
      if (jobLinks.length > EMAIL_JOB_LINK_LIMIT) {
        error = { class: "link_cap_truncated", retryable: false, stage: EXTRACTION_STAGE, message: `${jobLinks.length} job links in the message; only the first ${EMAIL_JOB_LINK_LIMIT} were processed (safety bound, Issue #180)` };
      }
      return { adapterId: GMAIL_GENERIC_ADAPTER_ID, opportunities, context, status: error ? "partial" : "success", extractionStatus: error ? "partial" : "ok", ...(error ? { error } : {}) };
    },
  };
}
