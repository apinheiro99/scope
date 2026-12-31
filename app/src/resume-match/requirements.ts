// Reads what a posting asks for: each known concept once, with the importance of the strongest place it appears in.
import { conceptsIn } from "./vocabulary.ts";

export type Importance = "required" | "preferred" | "mentioned";
export interface Requirement { name: string; importance: Importance }

export const IMPORTANCE_WEIGHT: Readonly<Record<Importance, number>> = { required: 1, mentioned: 0.5, preferred: 0.35 };

const MAX_HEADING_LENGTH = 70;
const IGNORED_HEADING = /\b(benefits?|perks?|compensation|salary|pay range|what we offer|equal opportunity|eeo|privacy|how to apply|about (us|the company|\w+$)|who we are|our (mission|values|story))\b/i;
const PREFERRED = /\b(preferred|nice[- ]to[- ]haves?|bonus|a plus|pluses|desired|ideally|stand out|great if)\b/i;
const REQUIRED_HEADING = /\b(requirements?|qualifications?|must[- ]haves?|who you are|about you|what you('|’)?(ll)? (bring|need|have)|you (have|bring)|looking for|skills|experience|good fit)\b/i;
const ALTERNATIVES = /\bor\b|\bsuch as\b|\be\.g\.|\bsimilar\b|\bequivalent\b/i;

type Section = Importance | "ignored";

function headingSection(line: string): Section | null {
  const text = line.replace(/^[#*\s]+|[*:\s]+$/g, "");
  if (!text || text.length > MAX_HEADING_LENGTH || /^\s*[-•·]/.test(line) || /[.;,]$/.test(text)) return null;
  if (IGNORED_HEADING.test(text) && !REQUIRED_HEADING.test(text)) return "ignored";
  if (PREFERRED.test(text)) return "preferred";
  if (REQUIRED_HEADING.test(text)) return "required";
  // An unmarked short line only starts a new section when it looks like a title.
  return /:\s*$/.test(line) || /^#|^\*\*/.test(line) || text === text.toUpperCase() || text.split(/\s+/).length <= 6 ? "mentioned" : null;
}

/**
 * The posting's requirements as seen by a candidate who proves `proven`. A line that offers alternatives ("Python, Go or
 * Java") is satisfied by any one of them, so its other options are not counted as missing.
 */
export function extractRequirements(title: string, description: string, proven: ReadonlySet<string>): Requirement[] {
  const strongest = new Map<string, Importance>();
  const add = (name: string, importance: Importance) => {
    const current = strongest.get(name);
    if (!current || IMPORTANCE_WEIGHT[importance] > IMPORTANCE_WEIGHT[current]) strongest.set(name, importance);
  };
  for (const name of conceptsIn(title)) add(name, "required");

  let section: Section = "mentioned";
  for (const line of description.split(/\r?\n/)) {
    const heading = headingSection(line);
    if (heading) section = heading;
    if (section === "ignored") continue;
    const importance: Importance = PREFERRED.test(line) ? "preferred" : section;
    const names = [...conceptsIn(line)];
    const satisfied = ALTERNATIVES.test(line) ? names.filter((name) => proven.has(name)) : [];
    for (const name of satisfied.length ? satisfied : names) add(name, importance);
  }
  return [...strongest].map(([name, importance]) => ({ name, importance }));
}
