// lib/read/rank-runs.ts — read model for scoring/rank-run aggregation.
// Closed history of the 0-5 role-profile scores that the match percentage replaced (migration 82).
// GROUP BY counts only from `scoring_runs` — never an individual posting's
// score/classification (that's the "no individual classification"
// guardrail carried over from routes/rank-runs.ts, Task #239).

export type RankRunsSummary = {
  total: number;
  byAlgoVersion: unknown[];
  byClassification: unknown[];
  /** Last time a scoring result CHANGED (history). Not proof that ranking ran: see lastCheckedAt. */
  lastRunAt: string | null;
  /** Freshness of the current ranking: the last time a run stored a match (posting_matches). */
  lastCheckedAt: string | null;
};

import type { DbDriver } from "../../db/driver.ts";
export async function getRankRunsSummaryAsync(db: DbDriver): Promise<RankRunsSummary> {
  const total = Number((await db.query<{ count: number }>("SELECT COUNT(*) AS count FROM scoring_runs"))[0]?.count ?? 0);
  const byAlgoVersion = await db.query("SELECT algo_version, COUNT(*) AS count FROM scoring_runs GROUP BY algo_version ORDER BY algo_version");
  const byClassification = await db.query("SELECT classification, COUNT(*) AS count FROM scoring_runs GROUP BY classification ORDER BY classification");
  const last = (await db.query<{ last: string | null }>("SELECT MAX(created_at) AS last FROM scoring_runs"))[0]?.last ?? null;
  const checked = (await db.query<{ last: string | null }>("SELECT MAX(scored_at) AS last FROM posting_matches"))[0]?.last ?? null;
  return { total, byAlgoVersion, byClassification, lastRunAt: last, lastCheckedAt: checked };
}
