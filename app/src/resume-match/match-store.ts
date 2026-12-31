// Stored matches: one row per posting and resume version. Rows of an older algorithm or older posting facts are outdated.
import type { DbDriver } from "../db/driver.ts";
import { ELIGIBLE_SQL } from "../onboarding-eligibility-store.ts";
import type { MatchResult } from "./matcher.ts";

export interface PendingPosting { postingId: number; factsId: number; title: string; description: string; location: string | null }
export interface StoredMatch extends MatchResult { postingId: number; factsId: number }

/** Postings that can be scored: eligible, with facts that say something. */
export const SCORABLE_SQL = `
    FROM postings p
    JOIN posting_facts pf ON pf.id = (SELECT MAX(id) FROM posting_facts WHERE posting_id = p.id)
   WHERE ${ELIGIBLE_SQL}
     AND COALESCE(pf.title, pf.company_name, pf.location, pf.description, '') <> ''`;

const CURRENT_MATCH = `SELECT 1 FROM posting_matches m
   WHERE m.posting_id = p.id AND m.resume_version_id = ? AND m.scoring_version = ? AND m.facts_id = pf.id`;

/**
 * The next postings without a current match, the most relevant first: those that matched any resume best before, then
 * the newest.
 */
export async function nextPending(db: DbDriver, resumeVersionId: number, scoringVersion: string, limit: number): Promise<PendingPosting[]> {
  return db.query<PendingPosting>(
    `SELECT p.id AS "postingId", pf.id AS "factsId", COALESCE(pf.title, '') AS title, COALESCE(pf.description, '') AS description, pf.location AS location
     ${SCORABLE_SQL} AND NOT EXISTS (${CURRENT_MATCH})
     ORDER BY (SELECT MAX(percent) FROM posting_matches WHERE posting_id = p.id) DESC NULLS LAST, p.id DESC
     LIMIT ?`,
    [resumeVersionId, scoringVersion, limit],
  );
}

/** Stores nothing when the version no longer holds the text the matches were computed from. */
export async function saveMatches(db: DbDriver, resumeVersionId: number, scoringVersion: string, contentHash: string, matches: StoredMatch[]): Promise<void> {
  await db.exec(
    `INSERT INTO posting_matches (posting_id, resume_version_id, scoring_version, facts_id, status, percent, explanation, scored_at)
     SELECT m."postingId", v.id, ?, m."factsId", m.status, m.percent, m.explanation, ?
       FROM jsonb_to_recordset(CAST(? AS jsonb)) AS m("postingId" bigint, "factsId" bigint, status text, percent smallint, explanation jsonb)
       JOIN postings p ON p.id = m."postingId"
       JOIN resume_versions v ON v.id = ? AND v.content_hash = ?
        FOR SHARE OF v
     ON CONFLICT (resume_version_id, posting_id) DO UPDATE SET scoring_version = excluded.scoring_version, facts_id = excluded.facts_id,
       status = excluded.status, percent = excluded.percent, explanation = excluded.explanation, scored_at = excluded.scored_at`,
    [scoringVersion, new Date().toISOString(), JSON.stringify(matches), resumeVersionId, contentHash],
  );
}

export interface MatchProgress { total: number; done: number }

/** How many scorable postings already have a match for the current version of the active resume. */
export async function matchProgress(db: DbDriver, resumeVersionId: number): Promise<MatchProgress> {
  const [row] = await db.query<{ total: number; done: number }>(
    `SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM posting_matches m WHERE m.posting_id = p.id AND m.resume_version_id = ? AND m.facts_id = pf.id)) AS done ${SCORABLE_SQL}`,
    [resumeVersionId],
  );
  return { total: Number(row.total), done: Number(row.done) };
}
