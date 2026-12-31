// Role family and level read from job titles, for postings and resumes alike.
type RoleFamily = "frontend" | "mobile" | "data" | "ai" | "research" | "platform" | "embedded" | "hardware" | "security"
  | "quality" | "systems" | "solutions" | "software" | "management" | "product" | "commercial" | "design" | "operations";

// First match wins, so the specific families come before the generic ones.
const FAMILIES: readonly (readonly [RoleFamily, RegExp])[] = [
  ["commercial", /\b(sales|account (executive|manager)|marketing|business development|recruit\w*|customer success|partnerships?)\b/i],
  ["solutions", /\b(solutions?|field|forward deployed|implementation|support|customer) (engineer|architect|consultant)\w*|\bconsultant\b/i],
  ["product", /\b(product|program|project) (manager|owner|lead)\b|\bproduct management\b/i],
  ["design", /\b(designer|ux|ui)\b/i],
  ["management", /\b(engineering|software|development) manager\b|\b(director|vp|vice president|head) of\b|\bdirector\b/i],
  ["security", /\bsecurity\b/i],
  ["quality", /\b(qa|quality|test|sdet|validation)\b/i],
  ["hardware", /\b(hardware|electrical|mechanical|fpga|asic|rf|optical|manufacturing|silicon)\b/i],
  ["embedded", /\b(embedded|firmware)\b/i],
  ["mobile", /\b(ios|android|mobile)\b/i],
  ["frontend", /\bfront-?end\b/i],
  ["research", /\bresearch\b|\bscientist\b|\bhpc\b|\bscientific\b/i],
  ["ai", /\b(ai|ml|machine learning|llm|genai|deep learning)\b/i],
  ["data", /\bdata\b|\banalytics\b/i],
  ["platform", /\b(platform|infrastructure|devops|sre|site reliability|cloud|reliability)\b/i],
  ["systems", /\bsystems? (engineer|architect)\w*/i],
  ["software", /\b(software|back-?end|full-?stack|api|python|distributed systems|developer|programmer|member of technical staff|application engineer)\b/i],
  ["operations", /\b(analyst|specialist|coordinator|administrator|technician|operator|accountant|counsel|nurse|manager)\b/i],
];

// Families whose day-to-day work overlaps enough to be a partial fit.
const RELATED: readonly (readonly RoleFamily[])[] = [
  ["software", "platform", "data", "ai"],
  ["ai", "research", "data"],
  ["platform", "systems", "security"],
  ["software", "frontend", "systems", "embedded", "mobile"],
  ["embedded", "hardware"],
];
const RELATED_FIT = 0.6;

const LEVELS: readonly (readonly [number, RegExp])[] = [
  [6, /\b(director|vp|vice president|head of|chief|distinguished)\b/i],
  [5, /\bprincipal\b|\barchitect\b/i],
  [4, /\bstaff\b|\blead\b|\bmanager\b/i],
  [3, /\bsenior\b|\bsr\b\.?|\bIII\b/i],
  [1, /\b(junior|jr|associate|entry[- ]level|new grad|graduate)\b/i],
  [0, /\bintern(ship)?\b|\bco-op\b/i],
];

export function familyOf(title: string): RoleFamily | null {
  return FAMILIES.find(([, pattern]) => pattern.test(title))?.[0] ?? null;
}

export function levelOf(title: string): number | null {
  // "Member of Technical Staff" names a job, not the staff level.
  const text = title.replace(/member of (the )?technical staff/i, "");
  return LEVELS.find(([, pattern]) => pattern.test(text))?.[0] ?? null;
}

/** 1 for a family the candidate has worked in, partial for a neighbouring one, 0 otherwise; null when the title says nothing. */
export function roleFit(title: string, candidate: ReadonlySet<RoleFamily>): number | null {
  const family = familyOf(title);
  if (!family || candidate.size === 0) return null;
  if (candidate.has(family)) return 1;
  return RELATED.some((group) => group.includes(family) && group.some((other) => candidate.has(other))) ? RELATED_FIT : 0;
}

/** Asking for less than the candidate offers costs little; asking for more costs more. Null when a level is not stated. */
export function levelFit(postingLevel: number | null, candidateLevel: number | null): number | null {
  if (postingLevel === null || candidateLevel === null) return null;
  const gap = postingLevel - candidateLevel;
  if (gap > 0) return Math.max(0, 1 - 0.4 * gap);
  return Math.max(0, 1 - 0.1 * gap * gap);
}

const TITLE_LINE = /\b(engineer|developer|architect|scientist|researcher|manager|lead|consultant|analyst|designer|director|specialist)\b/i;
const MAX_TITLE_LENGTH = 140;

/** Families and highest level of the job titles in a markdown resume (its headings and bold lines). */
export function readResumeRoles(resume: string): { families: Set<RoleFamily>; level: number | null } {
  const families = new Set<RoleFamily>();
  let level: number | null = null;
  for (const line of resume.split(/\r?\n/)) {
    if (!/^\s*(#|\*\*)/.test(line) || line.length > MAX_TITLE_LENGTH || !TITLE_LINE.test(line)) continue;
    for (const title of line.split(/[|/•·]/)) {
      const family = familyOf(title);
      // "operations" only collects generic words (specialist, analyst): sharing it is no evidence of similar work.
      if (family && family !== "operations") families.add(family);
      const found = levelOf(title);
      if (found !== null) level = Math.max(level ?? 0, found);
    }
  }
  return { families, level };
}
const LEVEL_WORDS = /^(senior|sr\.?|junior|jr\.?|staff|principal|lead|head|chief|associate|intern)$/i;

const wordsOf = (text: string): string[] => text.trim().split(/\s+/).filter((word) => word && !LEVEL_WORDS.test(word));
/** "PLATFORM engineer" -> "Platform Engineer"; two-letter words are acronyms ("AI"). */
const titleCase = (words: string[]): string =>
  words.map((word) => (word.length <= 2 ? word.toUpperCase() : word[0].toUpperCase() + word.slice(1).toLowerCase())).join(" ");

/** The role titles of one line segment; "AI Infrastructure & Platform Engineer" names two engineers sharing the noun. */
function titlesOf(segment: string): string[] {
  const parts = segment.split("&").map(wordsOf);
  const last = parts[parts.length - 1].at(-1) ?? "";
  const shared = parts.length > 1 && TITLE_LINE.test(last) ? last : null;
  return parts.flatMap((words) => {
    const noun = words.map((word) => TITLE_LINE.test(word)).lastIndexOf(true);
    if (noun >= 1) return [words.slice(noun - 1, noun + 1)];
    return noun < 0 && shared && words.length >= 2 ? [[...words.slice(-2), shared]] : [];
  }).filter((words) => /^[a-z]/i.test(words[words.length - 2])).map(titleCase);
}

/** Short role titles of a resume ("Platform Engineer"), in the order they appear: what a posting title can match. */
export function roleKeywords(resume: string, limit = 8): string[] {
  const found = new Map<string, string>();
  for (const line of resume.split(/\r?\n/)) {
    if (!/^\s*(#|\*\*)/.test(line) || line.length > MAX_TITLE_LENGTH || !TITLE_LINE.test(line)) continue;
    for (const title of line.replace(/[#*_]|\(.*?\)/g, "").split(/[|/•·,]/).flatMap(titlesOf)) {
      if (familyOf(title) !== "operations") found.set(title.toLowerCase(), title);
    }
  }
  return [...found.values()].slice(0, limit);
}

export type { RoleFamily };
