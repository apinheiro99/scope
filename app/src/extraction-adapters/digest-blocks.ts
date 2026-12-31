// src/extraction-adapters/digest-blocks.ts — per-job blocks of e-mail digests (Taiga SCOPE Story #269,
// Issues #179/#180/#244). A digest carries, next to each job link, that job's own title, company and
// location. Reading them from the block (instead of from the e-mail subject) is what keeps the 5th job
// of a LinkedIn digest from being stored as the first job's company and title.
//
// Only layouts verified on real stored envelopes are recognised, keyed by the host of the `View job:` link:
//   linkedin.com   <title> / <company> / <location> [noise lines] / `View job: <url>`
//   jobleads.com   <title> / `- <location>` / `- <mode>` / `- <salary>` ... / `View job: <url>` (no company)
// Anything else yields no block: the caller leaves the fields absent rather than guessing.

export interface DigestBlock {
  title: string;
  /** Empty when the layout does not carry one (JobLeads hides the company until the click). */
  company: string;
  location: string;
  /** Layout the block was read with, recorded as the field source. */
  layout: "linkedin" | "jobleads";
}

const VIEW_JOB_RE = /^\s*View job:\s*(\S+)\s*$/;
// Lines LinkedIn prints under the location that are not part of the job's identity.
const LINKEDIN_NOISE_RE = /actively hiring|apply with|alumni|connection|applicants|easy apply|promoted|school|be an early|reposted|hybrid|remote|on-site|\bvia\b.*\bjob/i;

// A line printed under the job that is not part of its identity (salary range, badges).
const LINKEDIN_SALARY_RE = /^[$€£]\s?\d[\d.,]*\s*[kKmM]?\b.*(?:\/|per)\s*(?:year|yr|hour|hr|month|mo)\b/i;
// Digest wrapper text that is never a job title (the intro line and the section headings of an alert digest).
const LINKEDIN_HEADING_RE = /^(?:your job alert\b|new jobs\b|jobs? (?:picked|recommended|that match)\b|top job picks?\b|see all jobs\b)|<[^>]+>/i;
const isLinkedinNoise = (line: string): boolean => LINKEDIN_SALARY_RE.test(line) || (LINKEDIN_NOISE_RE.test(line) && line.split(/\s+/).length > 1);

/**
 * `<title> / <company> / <location>` of one LinkedIn block, read from the lines nearest to `View job:`. The intro line and
 * the section heading of a digest sit in front of the first job of a message or of a section without any separator, so
 * the identity is the LAST three lines of the nearest group that is not only badges, never the first lines back to the
 * boundary (Issue #486). A heading or markup in the title position means no block: nothing is guessed.
 */
function linkedinIdentityLines(groups: string[][]): string[] | null {
  let idx = groups.length - 1;
  while (idx >= 0 && groups[idx].every(isLinkedinNoise)) idx--;
  if (idx < 0) return null;
  let g = [...groups[idx]];
  while (g.length > 3 && isLinkedinNoise(g[g.length - 1])) g.pop();
  if (g.length > 3) g = g.slice(-3);
  if (g.length < 2) return null;
  if (LINKEDIN_HEADING_RE.test(g[0]) || LINKEDIN_HEADING_RE.test(g[1])) return null;
  return g;
}

/** Drops a trailing salary fragment ("Meta: up to $247K/year", "Acme - $120k") from a company name. */
export function stripSalaryTail(name: string): string {
  return name
    .replace(/\s*[:,\-–—|]?\s*(?:up to|from|salary|paying)?\s*[$€£]\s?\d[\d.,]*\s*[kKmM]?(?:\s*(?:\/|per)\s*\w+)?(?:\s*[-–]\s*[$€£]?\s?\d[\d.,]*\s*[kKmM]?(?:\s*(?:\/|per)\s*\w+)?)?\s*$/i, "")
    .replace(/\s*[:,\-–—|]\s*$/, "")
    .trim();
}

function layoutFor(url: string): DigestBlock["layout"] | null {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === "linkedin.com" || host.endsWith(".linkedin.com")) return "linkedin";
    if (host === "jobleads.com" || host.endsWith(".jobleads.com")) return "jobleads";
  } catch {
    // not a URL: no layout
  }
  return null;
}

/** Block per `View job:` URL (exact string as printed in the body). Links that are not in a recognised block are absent. */
export function parseViewJobBlocks(bodyText: string): Map<string, DigestBlock> {
  const lines = bodyText.split(/\r?\n/);
  const blocks = new Map<string, DigestBlock>();
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(VIEW_JOB_RE);
    if (!m) continue;
    const url = m[1];
    const layout = layoutFor(url);
    if (!layout) continue;

    // Walk back to the previous boundary: a separator rule (possibly glued to the end of a line), or any line that carries a URL.
    // Lines are kept in contiguous groups (a blank or whitespace-only line closes a group).
    const groups: string[][] = [[]];
    for (let j = i - 1; j >= 0; j--) {
      const t = lines[j].trim();
      if (/-{5,}$/.test(t) || /https?:\/\//i.test(t)) break;
      if (t) groups[0].unshift(t);
      else if (groups[0].length) groups.unshift([]);
    }
    const nonEmpty = groups.filter((g) => g.length);
    const collected = nonEmpty.flat();
    if (collected.length < 2) continue;

    if (layout === "jobleads") {
      if (!collected[1].startsWith("- ")) continue;
      blocks.set(url, { title: collected[0], company: "", location: collected[1].slice(2).trim(), layout });
    } else {
      const identity = linkedinIdentityLines(nonEmpty);
      if (!identity) continue;
      const [title, company, location = ""] = identity;
      blocks.set(url, { title, company: stripSalaryTail(company), location: LINKEDIN_NOISE_RE.test(location) && location.split(/\s+/).length > 3 ? "" : location, layout });
    }
  }
  return blocks;
}
