// lib/read/ranking.ts — read model of the current ranking: the stored match (posting_matches) of every eligible posting with
// the current version of the active resume, joined with its latest facts, liveness and application status. Nothing is
// scored here; switching to a resume that is already scored changes the answer at once. Read-only.
import type { DbDriver } from "../../db/driver.ts";
import { ELIGIBLE_SQL } from "../../onboarding-eligibility-store.ts";
import { applicationKeyMap, applicationStatusFor, computeRankScore } from "../../ranking-policy.ts";
import type { MatchExplanation } from "../../resume-match/matcher.ts";
import { ACTIVE_RESUME_VERSION_SQL } from "../../resume-match/resume-store.ts";

export const NO_SCORE_REASONS = ["no_facts_text", "not_enough_data", "not_scored_yet"] as const;
export type NoScoreReason = (typeof NO_SCORE_REASONS)[number];
export const RANKING_SORTS = ["rank", "recent", "company"] as const;
export type RankingSort = (typeof RANKING_SORTS)[number];
export const MAX_LIMIT = 500;
export const DEFAULT_LIMIT = 50;
/** Lower bounds of the percentage ranges in the summary, highest first. */
const RANGE_STARTS = [80, 60, 40, 20, 0] as const;

export type RankingItem = {
  postingId: number;
  company: string;
  title: string;
  location: string | null;
  url: string | null;
  scored: boolean;
  noScoreReason: NoScoreReason | null;
  /** 0-100: how much of what the posting asks for the active resume covers. */
  matchPercent: number | null;
  rankScore: number | null;
  liveness: string;
  applicationStatus: string;
  scoredAt: string | null;
  /** The posting's facts are newer than its match: the next run computes it again. */
  stale: boolean;
};

export type RankingQuery = { scored?: boolean; minPercent?: number; q?: string; sort?: RankingSort; limit?: number; offset?: number };
export type RankingPage = { items: RankingItem[]; total: number; limit: number; offset: number };

export type RankingSummary = {
  resume: { id: number; name: string; version: number } | null;
  postings: number;
  scored: number;
  unscored: number;
  noScoreReasons: Record<NoScoreReason, number>;
  byPercent: { from: number; count: number }[];
  stale: number;
  lastScoredAt: string | null;
};

export type PostingMatch = { resume: string; percent: number | null; status: string; scoredAt: string; explanation: MatchExplanation };

type Row = {
  id: number; url: string | null; company: string; title: string; location: string | null; has_text: boolean; facts_id: number | null;
  match_status: string | null; percent: number | null; match_facts_id: number | null; scored_at: string | null; liveness: string | null;
};

const ROWS_SQL = `
  SELECT p.id AS id, ps.canonical_url AS url,
         COALESCE(NULLIF(c.name, ''), pf.company_name, '') AS company, COALESCE(NULLIF(pf.title, ''), p.title) AS title,
         NULLIF(pf.location, '') AS location,
         COALESCE(pf.title, pf.company_name, pf.location, pf.description, '') <> '' AS has_text, pf.id AS facts_id,
         m.status AS match_status, m.percent AS percent, m.facts_id AS match_facts_id, m.scored_at AS scored_at, jl.result AS liveness
    FROM postings p
    JOIN posting_sources ps ON ps.id = (SELECT MIN(id) FROM posting_sources WHERE posting_id = p.id)
    LEFT JOIN companies c ON c.id = p.company_id
    LEFT JOIN posting_facts pf ON pf.id = (SELECT MAX(id) FROM posting_facts WHERE posting_id = p.id)
    LEFT JOIN posting_matches m ON m.posting_id = p.id AND m.resume_version_id = ${ACTIVE_RESUME_VERSION_SQL}
    LEFT JOIN job_liveness jl ON jl.posting_id = p.id
   WHERE ${ELIGIBLE_SQL}`;

const SORTS: Record<RankingSort, (a: RankingItem, b: RankingItem) => number> = {
  // unscored last, then best rank score; postingId keeps the order total and stable
  rank: (a, b) => (b.rankScore ?? -Infinity) - (a.rankScore ?? -Infinity) || a.postingId - b.postingId,
  recent: (a, b) => b.postingId - a.postingId,
  company: (a, b) => a.company.localeCompare(b.company) || a.title.localeCompare(b.title) || a.postingId - b.postingId,
};

function noScoreReason(row: Row): NoScoreReason | null {
  if (row.percent !== null) return null;
  if (!row.has_text) return "no_facts_text";
  return row.match_status === "not_enough_data" ? "not_enough_data" : "not_scored_yet";
}

/** Every eligible posting, unsorted and unpaged: one read for callers that need the whole ranking. */
export async function loadRankingItemsAsync(db: DbDriver): Promise<RankingItem[]> {
  const [applicationRows, rows] = await Promise.all([
    db.query<{ url: string; status: string }>("SELECT url, status FROM applications WHERE url IS NOT NULL"),
    db.query<Row>(ROWS_SQL),
  ]);
  const applications = applicationKeyMap(applicationRows);
  return rows.map((row) => {
    const applicationStatus = applicationStatusFor(applications, row.url);
    return {
      postingId: row.id, company: row.company, title: row.title, location: row.location, url: row.url,
      scored: row.percent !== null, noScoreReason: noScoreReason(row), matchPercent: row.percent,
      rankScore: row.percent === null ? null : computeRankScore(row.percent, row.liveness, applicationStatus),
      liveness: row.liveness ?? "unknown", applicationStatus, scoredAt: row.scored_at,
      stale: row.match_facts_id !== null && row.match_facts_id !== row.facts_id,
    };
  });
}

export async function listRankingAsync(db: DbDriver, q: RankingQuery = {}): Promise<RankingPage> {
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT);
  const offset = Math.max(Math.trunc(q.offset ?? 0), 0);
  const term = q.q?.toLowerCase();
  const items = (await loadRankingItemsAsync(db))
    .filter((i) => q.scored === undefined || i.scored === q.scored)
    .filter((i) => q.minPercent === undefined || (i.matchPercent !== null && i.matchPercent >= q.minPercent))
    .filter((i) => !term || i.title.toLowerCase().includes(term) || i.company.toLowerCase().includes(term))
    .sort(SORTS[q.sort ?? "rank"]);
  return { items: items.slice(offset, offset + limit), total: items.length, limit, offset };
}

export async function getRankingSummaryAsync(db: DbDriver): Promise<RankingSummary> {
  const [items, resumes] = await Promise.all([
    loadRankingItemsAsync(db),
    db.query<{ id: number; name: string; version: number }>(
      `SELECT r.id AS id, r.name AS name, v.version AS version FROM resume_versions v JOIN resumes r ON r.id = v.resume_id WHERE v.id = ${ACTIVE_RESUME_VERSION_SQL}`,
    ),
  ]);
  const noScoreReasons: Record<NoScoreReason, number> = { no_facts_text: 0, not_enough_data: 0, not_scored_yet: 0 };
  const byPercent = RANGE_STARTS.map((from) => ({ from, count: 0 }));
  let lastScoredAt: string | null = null;
  for (const item of items) {
    if (item.noScoreReason) noScoreReasons[item.noScoreReason]++;
    else byPercent.find((range) => item.matchPercent! >= range.from)!.count++;
    if (item.scoredAt && (!lastScoredAt || item.scoredAt > lastScoredAt)) lastScoredAt = item.scoredAt;
  }
  const scored = items.filter((item) => item.scored).length;
  return {
    resume: resumes[0] ?? null, postings: items.length, scored, unscored: items.length - scored,
    noScoreReasons, byPercent, stale: items.filter((item) => item.stale).length, lastScoredAt,
  };
}

/** The stored match of one posting with the active resume, with its explanation; null when there is none yet. */
export async function getPostingMatchAsync(db: DbDriver, postingId: number): Promise<PostingMatch | null> {
  const [match] = await db.query<Omit<PostingMatch, "explanation"> & { explanation: string }>(
    `SELECT r.name AS resume, m.percent AS percent, m.status AS status, m.scored_at AS "scoredAt", m.explanation::text AS explanation
       FROM posting_matches m
       JOIN resume_versions v ON v.id = m.resume_version_id
       JOIN resumes r ON r.id = v.resume_id
      WHERE m.posting_id = ? AND m.resume_version_id = ${ACTIVE_RESUME_VERSION_SQL}`,
    [postingId],
  );
  return match ? { ...match, explanation: JSON.parse(match.explanation) as MatchExplanation } : null;
}
