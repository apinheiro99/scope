// match-block.ts — the only place where Analytics knows how a posting is scored. Change the score here.
import type { DbDriver } from "../db/driver.ts";
import { ACTIVE_RESUME_VERSION_SQL } from "../resume-match/resume-store.ts";

const BANDS = [
  { min: 80, label: "80–100%" },
  { min: 60, label: "60–79%" },
  { min: 40, label: "40–59%" },
  { min: 20, label: "20–39%" },
  { min: 0, label: "0–19%" },
] as const;

export interface MatchBlock { bands: { label: string; count: number }[]; scored: number; unscored: number }

export const matchBandLabel = (percent: number): string => BANDS.find((b) => percent >= b.min)!.label;

/** Match of the postings first seen since `since` with the current version of the active resume. */
export async function readMatchBlock(db: DbDriver, since: string): Promise<MatchBlock> {
  const rows = await db.query<{ percent: number | null; n: number }>(
    `SELECT m.percent AS percent, COUNT(*) AS n
       FROM postings p
       LEFT JOIN posting_matches m ON m.posting_id = p.id AND m.resume_version_id = ${ACTIVE_RESUME_VERSION_SQL}
      WHERE p.created_at >= ?
      GROUP BY m.percent`,
    [since],
  );
  const counts = new Map<string, number>(BANDS.map((b) => [b.label, 0]));
  let scored = 0;
  let unscored = 0;
  for (const row of rows) {
    const n = Number(row.n);
    if (row.percent === null) { unscored += n; continue; }
    const label = matchBandLabel(Number(row.percent));
    counts.set(label, counts.get(label)! + n);
    scored += n;
  }
  return { bands: [...counts].map(([label, count]) => ({ label, count })), scored, unscored };
}
