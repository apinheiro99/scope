#!/usr/bin/env node
// src/opportunity-ranking.ts — Opportunity Ranking stage: stores how well every eligible posting matches the active resume.
//
// One run fills in what is missing or outdated for the active resume, in committed batches, so progress is visible,
// an interrupted run loses at most one batch and a second concurrent run only repeats harmless work. The active resume is
// read again before each batch: switching resumes redirects a run that is already going.
// Liveness and application status never change a match; they only order the list (ranking-policy.ts).
// Deterministic and local: no model call. Usage: node src/opportunity-ranking.ts [--json]
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { load as yamlLoad } from "js-yaml";
import { admitOrExit } from "./maintenance/state.ts";
import { DbDriver, runtimeDatabaseTarget } from "./db/driver.ts";
import type { CandidateLocation } from "./resume-match/location.ts";
import { MATCH_ALGORITHM, ResumeMatcher } from "./resume-match/matcher.ts";
import { nextPending, saveMatches } from "./resume-match/match-store.ts";
import { ensureResumeMatchSchema } from "./resume-match/migration.ts";
import { resumeFilePath, syncResumeFile } from "./resume-match/resume-file.ts";
import { ResumeStore } from "./resume-match/resume-store.ts";

const PROFILE_PATH = process.env.SCOPE_PROFILE || `${process.env.SCOPE_PRIVATE_DIR ? `${process.env.SCOPE_PRIVATE_DIR}/` : ''}config/profile.yml`;
const BATCH_SIZE = 250;

export interface RankRunResult { scored: number; notEnoughData: number }

/** Scores every posting that has no current match for the active resume. Running it again with nothing new writes nothing. */
export async function runRanking(db: DbDriver, location: CandidateLocation): Promise<RankRunResult> {
  const resumes = new ResumeStore(db);
  const scoringVersion = scoringVersionFor(location);
  const result: RankRunResult = { scored: 0, notEnoughData: 0 };
  let matcherHash: string | null = null;
  let matcher!: ResumeMatcher;
  for (;;) {
    const active = await resumes.active();
    if (!active) throw new Error("there is no active resume to match postings with: add one on the CV screen");
    if (active.contentHash !== matcherHash) {
      matcher = new ResumeMatcher(active.content, location);
      matcherHash = active.contentHash;
    }

    const pending = await nextPending(db, active.versionId, scoringVersion, BATCH_SIZE);
    if (pending.length === 0) return result;
    const matches = pending.map((posting) => ({ postingId: posting.postingId, factsId: posting.factsId, ...matcher.match(posting) }));
    await saveMatches(db, active.versionId, scoringVersion, active.contentHash, matches);
    for (const match of matches) result[match.status === "scored" ? "scored" : "notEnoughData"]++;
  }
}

/** Identifies the rules a match was computed with, including the candidate's location, which the resume text does not define. */
export function scoringVersionFor(location: CandidateLocation): string {
  const place = createHash("sha256").update(JSON.stringify([location.city, location.country])).digest("hex").slice(0, 8);
  return `${MATCH_ALGORITHM}:${place}`;
}

/** The candidate's location. A missing profile is an error: without it every location would silently stop counting. */
export function readCandidateLocation(path: string): CandidateLocation {
  if (!existsSync(path)) throw new Error(`profile not found: ${path} (set SCOPE_PRIVATE_DIR or SCOPE_PROFILE)`);
  const profile = yamlLoad(readFileSync(path, "utf-8")) as { location?: { city?: string; country?: string } } | null;
  return { city: profile?.location?.city ?? null, country: profile?.location?.country ?? null };
}

async function main() {
  admitOrExit("opportunity-ranking");
  const db = new DbDriver(runtimeDatabaseTarget());
  try {
    await ensureResumeMatchSchema(db); // upgrades a database deployed before migration 82
    await syncResumeFile(new ResumeStore(db), resumeFilePath());
    const result = await runRanking(db, readCandidateLocation(PROFILE_PATH));
    console.log(process.argv.includes("--json") ? JSON.stringify(result, null, 2) : `Opportunity Ranking: scored ${result.scored} | not enough data ${result.notEnoughData}`);
  } finally {
    await db.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
