// The match percentage: how much of what a posting asks for the resume covers. Pure, deterministic and local.
//
//   percent = weighted mean of the fits that are known, over
//     requirements  share of the posting's requirements the resume proves, weighted by importance
//     role          same, neighbouring or different kind of job
//     seniority     distance between the level asked for and the level held
//     location      remote at home, near, far or abroad
//
// A fit the posting does not state is left out of the mean, never counted as zero. Without enough requirements to
// compare there is no percentage at all: the result is "not_enough_data".
import { extractRequirements, IMPORTANCE_WEIGHT, type Requirement } from "./requirements.ts";
import { levelFit, levelOf, readResumeRoles, roleFit, type RoleFamily } from "./role.ts";
import { locationFit, type CandidateLocation } from "./location.ts";
import { provenConcepts } from "./vocabulary.ts";

/** Change it whenever a rule changes: every stored score of another version is then recomputed in the background. */
export const MATCH_ALGORITHM = "requirement-coverage-v1";
export const MIN_REQUIREMENTS = 4;

export const FIT_WEIGHTS = { requirements: 55, role: 25, seniority: 10, location: 10 } as const;
export type FitName = keyof typeof FIT_WEIGHTS;

export interface PostingText { title: string; description: string; location: string | null }
export interface MatchExplanation {
  /** 0..1 per part; null = the posting does not state it. */
  fits: Record<FitName, number | null>;
  matched: Requirement[];
  missing: Requirement[];
}
export type MatchResult = { status: "scored" | "not_enough_data"; percent: number | null; explanation: MatchExplanation };

/** One resume, read once and compared with many postings. */
export class ResumeMatcher {
  private readonly proven: ReadonlySet<string>;
  private readonly families: ReadonlySet<RoleFamily>;
  private readonly level: number | null;
  private readonly location: CandidateLocation;

  constructor(resume: string, location: CandidateLocation) {
    this.proven = provenConcepts(resume);
    ({ families: this.families, level: this.level } = readResumeRoles(resume));
    this.location = location;
  }

  match(posting: PostingText): MatchResult {
    const requirements = extractRequirements(posting.title, posting.description, this.proven);
    const matched = requirements.filter((r) => this.proven.has(r.name));
    const missing = requirements.filter((r) => !this.proven.has(r.name));
    const fits: MatchExplanation["fits"] = {
      requirements: requirements.length >= MIN_REQUIREMENTS ? totalWeight(matched) / totalWeight(requirements) : null,
      role: roleFit(posting.title, this.families),
      seniority: levelFit(levelOf(posting.title), this.level),
      location: locationFit(posting.location, this.location),
    };
    const percent = fits.requirements === null ? null : weightedPercent(fits);
    return { status: percent === null ? "not_enough_data" : "scored", percent, explanation: { fits, matched, missing } };
  }
}

function totalWeight(requirements: Requirement[]): number {
  return requirements.reduce((sum, r) => sum + IMPORTANCE_WEIGHT[r.importance], 0);
}

function weightedPercent(fits: MatchExplanation["fits"]): number {
  let earned = 0;
  let possible = 0;
  for (const [name, weight] of Object.entries(FIT_WEIGHTS) as [FitName, number][]) {
    const fit = fits[name];
    if (fit === null) continue;
    earned += fit * weight;
    possible += weight;
  }
  return Math.round((100 * earned) / possible);
}
