// src/extraction-adapters/digest-row-adapters.ts — Opportunity Extraction adapters for e-mail digests whose job
// links are tracking/redirect links (Taiga SCOPE Story #270, Issues #178 and #182; Epic #40).
//
//   MyJobHelper   links go through four redirects and end in a click beacon unique per click; fetching them would
//                 also register clicks for the recipient. The row text (title, salary, company, city) is on the anchor.
//
// What is shared: the rows come from the anchors the collector stored (href + text + preceding lines), so a link is
// paired with ITS own row. Neither link can identify the posting (it differs per e-mail), so the identity is a
// provider-scoped digest fingerprint over company + title + location. It merges the same listing re-sent on another
// day, within one provider only, and is labelled as such (`digest-fingerprint:`); it is NOT a general title+company
// rule: Posting Enrichment still never merges across origins on those.
// Unsafe links (unsubscribe, preferences, "change search") are never opportunities and never reach a resolver.
import { createHash } from "node:crypto";
import { parseEmailEnvelope, unescapeHtml, type EmailAnchor } from "../email-intake-envelope.ts";
import { EXTRACTION_STAGE, type ExtractedField, type ExtractedOpportunity, type ExtractionAdapter, type ExtractionInput, type ExtractionOutput } from "../opportunity-extraction.ts";
import type { IntakeError } from "../intake-queue-store.ts";
import { EMAIL_JOB_LINK_LIMIT, isDenylisted, classifyMessageType, type EmailItemContext, type EmailLinkDetail } from "./gmail-generic.ts";

export const MYJOBHELPER_ADAPTER_ID = "myjobhelper@1";

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** Provider-scoped identity of a digest row. Two rows with the same company, title and location are one listing. */
export function digestFingerprint(company: string, title: string, location: string): string {
  return `digest-fingerprint:${createHash("sha1").update(`${norm(company)}|${norm(title)}|${norm(location)}`).digest("hex").slice(0, 24)}`;
}

const verbatim = (value: string, source: string): ExtractedField => ({ value, reliability: value ? "verbatim" : "absent", source: value ? source : "none" });
const heuristic = (value: string, source: string): ExtractedField => ({ value, reliability: value ? "heuristic" : "absent", source: value ? source : "none" });

function finish(adapterId: string, opportunities: ExtractedOpportunity<EmailLinkDetail>[], context: EmailItemContext, found: number, noJobDecision: string): ExtractionOutput<EmailLinkDetail, EmailItemContext> {
  if (!opportunities.length) {
    return { adapterId, opportunities, context, status: "success", extractionStatus: "unrecognized", rejection: { decision: noJobDecision } };
  }
  let error: IntakeError | undefined;
  if (found > EMAIL_JOB_LINK_LIMIT) {
    error = { class: "link_cap_truncated", retryable: false, stage: EXTRACTION_STAGE, message: `${found} job rows in the message; only the first ${EMAIL_JOB_LINK_LIMIT} were processed (safety bound)` };
  }
  return { adapterId, opportunities: opportunities.slice(0, EMAIL_JOB_LINK_LIMIT), context, status: error ? "partial" : "success", extractionStatus: error ? "partial" : "ok", ...(error ? { error } : {}) };
}

// ---------------------------------------------------------------------------
// MyJobHelper
// ---------------------------------------------------------------------------

export interface MyJobHelperRow { href: string; title: string; company: string; location: string; titleTruncated: boolean }

const MJH_PLACE_TAIL = /\s*,\s*([^,]+?)\s*,\s*([A-Z]{2})$/;
const MJH_SALARY = /^(?<title>.*?)\s*(?:\.{2,})?\s*Estimated\s+\$[\d.,]+(?:\/\w+)?\s*-\s*\$[\d.,]+(?:\/\w+)?\s*-\s*(?<company>.+)$/;

/** "<Title> .... [Estimated $a/hr - $b/hr -] <Company>, <City> , <ST>": null when the text is not a complete job row. */
export function parseMyJobHelperRow(text: string): Omit<MyJobHelperRow, "href"> | null {
  const t = text.replace(/\s+/g, " ").trim();
  const place = t.match(MJH_PLACE_TAIL);
  if (!place) return null;
  const rest = t.slice(0, place.index).trim();
  let title: string;
  let company: string;
  let titleTruncated = false;
  const sal = rest.match(MJH_SALARY);
  if (sal?.groups) {
    title = sal.groups.title;
    company = sal.groups.company;
    titleTruncated = /\.{2,}\s*Estimated/.test(rest);
  } else {
    const dots = rest.split(/\s*\.{2,}\s*/);
    if (dots.length !== 2 || !dots[0] || !dots[1]) return null;
    [title, company] = dots;
    titleTruncated = true;
  }
  title = title.replace(/[\s\-/]+$/, "").trim();
  company = company.trim();
  if (!title || !company) return null;
  return { title, company, location: `${place[1].trim()}, ${place[2]}`, titleTruncated };
}

const MJH_HOURLY = /^Estimated\s+\$[\d.,]+\/hr\s*-\s*/;

/**
 * Company and title in separate elements: "<Company>" / "[Estimated $a/hr -] <Title>..., <City> , <ST>", or
 * "<Company>" [/ "-" / salary] / "<Title>" / "<City, ST>". A first cell ending in dots is a truncated title, not a company.
 */
function parseMyJobHelperCells(cells: string[]): Omit<MyJobHelperRow, "href"> | null {
  const parts = cells.filter((c) => c !== "-");
  const [company = "", second = ""] = parts;
  if (!company || /\.{2,}$/.test(company)) return null;
  let title: string;
  let place: RegExpMatchArray | null;
  if (parts.length === 2) {
    const tail = second.match(MJH_PLACE_TAIL);
    title = second.slice(0, tail?.index).replace(MJH_HOURLY, "");
    // Without the salary or the truncation dots this is indistinguishable from "<Title>" / "<Company>, <City>, <ST>".
    place = tail && (MJH_HOURLY.test(second) || /\.{2,}$/.test(title)) ? tail : null;
  } else {
    if (parts.length < 2 || parts.length > 4 || (parts.length === 4 && !second.includes("$"))) return null;
    title = parts[parts.length - 2];
    place = parts[parts.length - 1].match(/^([^,|]+?)\s*,\s*([A-Z]{2})$/);
  }
  if (!place) return null;
  const titleTruncated = /\.{2,}$/.test(title);
  title = title.replace(/\s*\.{2,}$/, "").trim();
  return title ? { title, company, location: `${place[1].trim()}, ${place[2]}`, titleTruncated } : null;
}

/**
 * The company-first layout ("<Company> [ - <salary>] <Title> <City, ST>"). Anchor text collapses the cell boundaries,
 * so rows come from the plain-text body (one per line, cells 4+ spaces apart), keyed by their normalized full line.
 */
function parseCompanyFirstRows(bodyText: string): Map<string, Omit<MyJobHelperRow, "href">> {
  const rows = new Map<string, Omit<MyJobHelperRow, "href">>();
  for (const rawLine of bodyText.split("\n")) {
    const line = unescapeHtml(rawLine.replace(/&nbsp;/g, " ")).trim();
    const cells = line.split(/\s{4,}/);
    if (cells.length !== 3 || !/^[^,]+,\s*[A-Z]{2}$/.test(cells[2])) continue;
    const company = cells[0].split(/\s+-\s+(?=(?:Estimated\s+)?\$)/)[0].trim();
    const title = cells[1].replace(/\s*\.{2,}$/, "").trim();
    const location = cells[2].replace(/\s*,\s*/, ", ");
    if (company && title) rows.set(norm(line), { title, company, location, titleTruncated: /\.{2,}$/.test(cells[1]) });
  }
  return rows;
}

export function parseMyJobHelperRows(anchors: EmailAnchor[], bodyText = ""): MyJobHelperRow[] {
  const companyFirst = parseCompanyFirstRows(bodyText);
  const seen = new Set<string>();
  const rows: MyJobHelperRow[] = [];
  for (const a of anchors) {
    if (!/^https:\/\/clicks\.alerts\.myjobhelper\.com\/f\//i.test(a.href) || seen.has(a.href)) continue;
    const row = parseMyJobHelperRow(a.text) ?? companyFirst.get(norm(a.text)) ?? parseMyJobHelperCells(a.cells ?? []);
    if (!row) continue; // unsubscribe, "View all now", "Click here", the "Featured" duplicates and incomplete rows
    seen.add(a.href);
    rows.push({ href: a.href, ...row });
  }
  return rows;
}

export function createMyJobHelperAdapter(): ExtractionAdapter<EmailLinkDetail, EmailItemContext> {
  return {
    id: MYJOBHELPER_ADAPTER_ID,
    sourceKind: "email",
    providers: ["MJH", "MyJobHelper"],
    async extract(input: ExtractionInput): Promise<ExtractionOutput<EmailLinkDetail, EmailItemContext>> {
      const env = parseEmailEnvelope(input);
      // The sender is a bulk job-alert service whose marketing subjects ("... IS INTERESTED in seeing your application")
      // match the lifecycle denylist; its mail is never correspondence, so the denylist is not applied here (Issue #178).
      const context: EmailItemContext = { messageId: env.messageId, messageType: "alert" };
      const rows = parseMyJobHelperRows(env.anchors ?? [], env.bodyText);
      context.jobLinksFound = rows.length;
      const opportunities = rows.map((r, linkIndex): ExtractedOpportunity<EmailLinkDetail> => ({
        linkIndex, link: r.href,
        company: verbatim(r.company, "digest-row:myjobhelper"),
        // A truncated title ("Food Service Worker ....") is what the e-mail shows, not the full title.
        title: r.titleTruncated ? heuristic(r.title, "digest-row:myjobhelper:truncated") : verbatim(r.title, "digest-row:myjobhelper"),
        detail: { location: verbatim(r.location, "digest-row:myjobhelper"), identityKey: digestFingerprint(r.company, r.title, r.location), resolveLink: false },
      }));
      return finish(MYJOBHELPER_ADAPTER_ID, opportunities, context, rows.length, "rejected_no_job_link");
    },
  };
}

// ---------------------------------------------------------------------------
// Wellfound
// ---------------------------------------------------------------------------
// The HTML links are opaque click trackers; the plain-text body has one block per job, closed by "Learn More <url>".

export const WELLFOUND_ADAPTER_ID = "wellfound@1";

const WELLFOUND_BLOCK_END = /Learn More\s*<(https:\/\/wellfound\.com\/[^>\s]+)>/;
const WELLFOUND_COMPANY = /^(.+?) \/ [\d,+-]+ Employees$/;

export interface WellfoundRow { href: string; title: string; company: string; location: string }

export function parseWellfoundRows(bodyText: string): WellfoundRow[] {
  const parts = bodyText.replace(/\r/g, "").split(new RegExp(WELLFOUND_BLOCK_END, "g"));
  const rows: WellfoundRow[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const paragraphs = parts[i].split(/\n\s*\n/).map((p) => p.replace(/\s+/g, " ").trim()).filter(Boolean);
    const at = paragraphs.findIndex((p) => WELLFOUND_COMPANY.test(p));
    if (at < 1) continue;
    const slug = parts[i + 1].match(/[?&]job_listing_slug=([\w-]+)/)?.[1];
    rows.push({
      href: slug ? `https://wellfound.com/jobs/${slug}` : parts[i + 1],
      title: paragraphs[at - 1],
      company: paragraphs[at].match(WELLFOUND_COMPANY)![1],
      // "<salary> | <location> | <experience> | <type>"; the salary may be empty.
      location: paragraphs[at + 1]?.split("|")[1]?.trim() ?? "",
    });
  }
  return rows;
}

export function createWellfoundAdapter(): ExtractionAdapter<EmailLinkDetail, EmailItemContext> {
  return {
    id: WELLFOUND_ADAPTER_ID,
    sourceKind: "email",
    providers: ["Wellfound"],
    async extract(input: ExtractionInput): Promise<ExtractionOutput<EmailLinkDetail, EmailItemContext>> {
      const env = parseEmailEnvelope(input);
      const context: EmailItemContext = { messageId: env.messageId, messageType: "alert" };
      const rows = parseWellfoundRows(env.bodyText);
      context.jobLinksFound = rows.length;
      const opportunities = rows.map((r, linkIndex): ExtractedOpportunity<EmailLinkDetail> => ({
        linkIndex, link: r.href,
        company: verbatim(r.company, "digest-row:wellfound"),
        title: verbatim(r.title, "digest-row:wellfound"),
        detail: {
          location: verbatim(r.location, "digest-row:wellfound"),
          // A promoted row has only an opaque per-message link, so it needs the row identity.
          ...(r.href.includes("/jobs/") ? {} : { identityKey: digestFingerprint(r.company, r.title, r.location) }),
          resolveLink: false,
        },
      }));
      return finish(WELLFOUND_ADAPTER_ID, opportunities, context, rows.length, "rejected_no_job_link");
    },
  };
}
