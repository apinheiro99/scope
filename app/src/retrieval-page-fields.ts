// src/retrieval-page-fields.ts — HTML -> the fields the identity guard judges. Taiga SCOPE Story #449 / Task #461, ADR-0059.
// One extractor for every stage (HTTP body or rendered DOM). Same extraction rules the benchmark of Story #398 measured:
// schema.org JobPosting JSON-LD first, LinkedIn's public job markup second, visible text last.
import type { RetrievedPageFields } from "./posting-identity-guard.ts";
import { htmlToStructuredText } from "./description-text.ts";

const ENTITIES: Array<[RegExp, string]> = [[/&nbsp;/g, " "], [/&amp;/g, "&"], [/&lt;/g, "<"], [/&gt;/g, ">"], [/&quot;/g, '"'], [/&#39;|&apos;|&#x27;/g, "'"]];
const decode = (s: string): string => ENTITIES.reduce((acc, [re, to]) => acc.replace(re, to), s);

// Description text keeps the structure of the page (paragraphs, list items, headings); see src/description-text.ts.
function stripTags(html: string): string {
  return htmlToStructuredText(html);
}

const first = (re: RegExp, s: string): string | null => {
  const m = re.exec(s);
  return m ? decode(stripTags(m[1])).trim() || null : null;
};

function flatten(x: unknown, out: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (Array.isArray(x)) x.forEach((v) => flatten(v, out));
  else if (x && typeof x === "object") {
    out.push(x as Record<string, unknown>);
    const graph = (x as Record<string, unknown>)["@graph"];
    if (graph) flatten(graph, out);
  }
  return out;
}

const asString = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);

const isoDay = (v: unknown): string | null => {
  const day = /^\d{4}-\d{2}-\d{2}/.exec(asString(v) ?? "")?.[0];
  return day && !Number.isNaN(Date.parse(day)) ? day : null;
};

function jobLocationText(value: unknown): string | null {
  const places = ([] as unknown[]).concat(value ?? []).map((place) => {
    const address = (place as { address?: unknown } | null)?.address;
    if (typeof address === "string") return address.trim();
    const a = (address ?? {}) as Record<string, unknown>;
    const country = typeof a.addressCountry === "object" && a.addressCountry ? (a.addressCountry as Record<string, unknown>).name : a.addressCountry;
    return [a.addressLocality, a.addressRegion, country].map((x) => asString(x)?.trim()).filter(Boolean).join(", ");
  });
  return [...new Set(places.filter(Boolean))].join(" · ") || null;
}

/** Containers whose content is the job description on pages without JSON-LD (the marker is the start tag's own attribute). */
const SECTION_MARKERS: RegExp[] = [
  /<(div|section)\b[^>]*\bid=["']job-detail-body["'][^>]*>/i, // amazon.jobs: description + qualifications
  /<(div|section)\b[^>]*\bitemprop=["']description["'][^>]*>/i,
  /<(div|section)\b[^>]*\bdata-automation-id=["']jobPostingDescription["'][^>]*>/i,
  /<(div|section)\b[^>]*\bid=["']jobDescriptionText["'][^>]*>/i,
  /<(div|section)\b[^>]*\bid=["']job-description["'][^>]*>/i, // JazzHR job page
  /<(div|section)\b[^>]*\bdata-bind=["']html:\s*pageData\(\)\.job\.description["'][^>]*>/i, // Oracle HCM Candidate Experience: only the JOB DESCRIPTION block (not ABOUT US / ABOUT THE TEAM)
];

/** The inner HTML of the element opened by `open` (depth-balanced on its own tag name), or null when it never closes. */
function innerHtml(doc: string, open: RegExpExecArray): string | null {
  const tag = open[1].toLowerCase();
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, "gi");
  const start = open.index + open[0].length;
  re.lastIndex = start;
  let depth = 1;
  for (let m = re.exec(doc); m; m = re.exec(doc)) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return doc.slice(start, m.index);
  }
  return null;
}

/**
 * JobLeads publishes only the "Job summary" in its JSON-LD; the qualifications, responsibilities, skills and benefits exist
 * only in the page's own cards (`data-testid="job-card-*"`). Identity still comes from the JSON-LD; this only completes the
 * description, and only when the cards say more than the JSON-LD does.
 */
const JOB_CARD = /<(div|section)\b[^>]*\bdata-testid=["']job-card-(?:summary|qualifications|responsibilities|skills|tools|education|benefits)["'][^>]*>/gi;
function jobCardsText(doc: string): string | null {
  const parts: string[] = [];
  for (const open of doc.matchAll(JOB_CARD)) {
    const inner = innerHtml(doc, open);
    const text = inner ? stripTags(inner) : "";
    if (text) parts.push(text);
  }
  return parts.length >= 2 ? parts.join("\n\n").slice(0, 20000) : null;
}

function descriptionSection(doc: string): string | null {
  for (const marker of SECTION_MARKERS) {
    const open = marker.exec(doc);
    const inner = open ? innerHtml(doc, open) : null;
    const text = inner ? stripTags(inner) : "";
    if (text.length >= 200) return text.slice(0, 20000);
  }
  return null;
}

/** Length of the text once every run of non-letter, non-digit characters counts as one separator. */
export function meaningfulLength(s: string): number {
  return s.replace(/[^\p{L}\p{N}]+/gu, " ").trim().length;
}

export function extractPageFields(html: string | null | undefined): RetrievedPageFields {
  const doc = html ?? "";
  const pageTitle = first(/<title[^>]*>([\s\S]*?)<\/title>/i, doc);
  const h1 = first(/<h1[^>]*>([\s\S]*?)<\/h1>/i, doc);
  const ogTitle =
    first(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i, doc) ??
    first(/<meta[^>]+content=["']([^"']*)["'][^>]+property=["']og:title["']/i, doc);
  const canonical = (/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i.exec(doc) ?? /<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i.exec(doc))?.[1] ?? null;

  let structured = false;
  let jobPosting: Record<string, unknown> | null = null;
  let title: string | null = null;
  let company: string | null = null;
  let identifier: string | null = null;
  let description: string | null = null;
  let descriptionSource: RetrievedPageFields["descriptionSource"] = null;

  for (const m of doc.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    let json: unknown;
    try {
      json = JSON.parse(m[1].trim());
    } catch {
      continue;
    }
    const posting = flatten(json).find((n) => ([] as unknown[]).concat(n["@type"] ?? []).includes("JobPosting"));
    if (!posting) continue;
    structured = true;
    jobPosting = posting;
    title = asString(posting.title);
    company = asString((posting.hiringOrganization as Record<string, unknown> | undefined)?.name);
    const id = posting.identifier;
    identifier = typeof id === "object" && id ? asString((id as Record<string, unknown>).value) : typeof id === "string" || typeof id === "number" ? String(id) : null;
    if (typeof posting.description === "string") {
      description = stripTags(posting.description);
      descriptionSource = "json-ld";
    }
    break;
  }

  const cards = jobCardsText(doc);
  if (cards && description && meaningfulLength(cards) > meaningfulLength(description)) description = cards;

  if (!description) {
    const li = /<div[^>]+class="[^"]*show-more-less-html__markup[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(doc);
    if (li) {
      description = stripTags(li[1]);
      descriptionSource = "linkedin-markup";
      structured = true;
      title ??= first(/<h[12][^>]*class="[^"]*top-card-layout__title[^"]*"[^>]*>([\s\S]*?)<\/h[12]>/i, doc);
      company ??= first(/<a[^>]+class="[^"]*topcard__org-name-link[^"]*"[^>]*>([\s\S]*?)<\/a>/i, doc);
    }
  }

  const text = stripTags(doc);
  // Characters that carry words: a page of empty bullets and separators is long but says nothing (Issue: posting 4540).
  if (!description && meaningfulLength(text) >= 800) {
    description = text.slice(0, 20000);
    descriptionSource = "body-text";
  }
  return {
    structured, jobPosting, identifier, canonical, titles: [title, ogTitle, h1, pageTitle].filter((t): t is string => Boolean(t)), company,
    text: text.slice(0, 4000), textLength: meaningfulLength(text), descriptionLength: description ? meaningfulLength(description) : 0, descriptionSource,
    description: description ? description.slice(0, 20000) : null,
    postedAt: isoDay(jobPosting?.datePosted),
    validThrough: isoDay(jobPosting?.validThrough) ? String(jobPosting?.validThrough).trim() : null,
    location: jobLocationText(jobPosting?.jobLocation),
    section: descriptionSection(doc),
  };
}
