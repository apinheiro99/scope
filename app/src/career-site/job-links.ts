// Which links of a career page are job openings. Strict on purpose: a page this cannot read goes to the AI queue,
// while a wrong guess would put junk among the person's postings.
import type { PageLink } from "../extraction/page-content.ts";
import { jobIdentity } from "../posting-identity.ts";

export type JobLink = { title: string; url: string };

const JOB_SECTION = /^(jobs?|careers?|positions?|openings?|vacanc(y|ies)|vagas?|oportunidades?|opportunit(y|ies)|stellen(angebote)?|karriere|emplois?|empleos?|trabalhe-conosco|join-us)$/i;
/** Words that mark a careers sub-page which is not an opening. */
const NOT_A_JOB = /(^|[-_/])(benefits|beneficios|culture|cultura|values|diversity|life|blog|news|faq|privacy|cookies|login|search|departments?|teams|locations)($|[-_/])/i;
const NOT_A_TITLE = /^(apply|view|see|read|learn|explore|find|browse|search|join|open|all|our|ver|veja|saiba|confira|candidate|envie)\b|\b(job|role|position) details\b/i;
/** The same text on this many links, and on most of them, is a button label. */
const REPEATED_LABEL = 3;
const MIN_TITLE = 5;
const MAX_TITLE = 150;

const host = (url: URL) => url.hostname.replace(/^www\./, "");

function isOpening(url: URL, page: URL): boolean {
  if (jobIdentity(url.href)) return true;
  if (host(url) !== host(page)) return false;
  const parts = url.pathname.split("/").filter(Boolean);
  const section = parts.findIndex((part) => JOB_SECTION.test(part));
  const slug = parts.at(-1) ?? "";
  // below a jobs section, ending in a job-like slug ("senior-engineer") or an id
  return section >= 0 && section < parts.length - 1 && /[\d_-]/.test(slug) && !NOT_A_JOB.test(parts.slice(section + 1).join("/"));
}

export function pickJobLinks(links: PageLink[], pageUrl: string): JobLink[] {
  const page = new URL(pageUrl);
  const jobs = links.flatMap((link) => {
    // a card link holds title, place and date on separate lines: the first one is the title
    const title = link.text.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
    if (title.length < MIN_TITLE || title.length > MAX_TITLE || !title.includes(" ") || NOT_A_TITLE.test(title)) return [];
    const url = new URL(link.url);
    return url.href !== page.href && isOpening(url, page) ? [{ title, url: url.href }] : [];
  });
  const count = new Map<string, number>();
  for (const job of jobs) count.set(job.title, (count.get(job.title) ?? 0) + 1);
  return jobs.filter((job) => count.get(job.title)! < REPEATED_LABEL || count.get(job.title)! * 2 <= jobs.length);
}
