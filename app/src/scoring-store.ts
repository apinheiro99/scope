// src/scoring-store.ts — scoring_runs store (Taiga SCOPE Story #9 / Task
// #37, ADR-0037). Split out of lib/posting-store.mjs's recordScoringRun/
// latestScore, ported to TypeScript on top of DbDriver.
import type { DbDriver } from "./db/driver.ts";

export interface RecordScoringRunOptions {
  postingId: number;
  profileId: string;
  score?: number | null;
  classification?: string | null;
  algoVersion?: string;
  inputsHash?: string | null;
}

interface InsertIdRow {
  id: number;
}

/**
 * Appends one scoring run. History only — "current" is just the latest row
 * for (posting_id, profile_id), queried directly (see latestScore).
 */
export async function recordScoringRun(db: DbDriver, opts: RecordScoringRunOptions): Promise<number> {
  const now = new Date().toISOString();
  const rows = await db.query<InsertIdRow>(
    `INSERT INTO scoring_runs (posting_id, profile_id, score, classification, algo_version, inputs_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    [
      opts.postingId,
      opts.profileId,
      opts.score ?? null,
      opts.classification ?? null,
      opts.algoVersion || "v1",
      opts.inputsHash ?? null,
      now,
    ],
  );
  return rows[0].id;
}

export async function latestScore(
  db: DbDriver,
  postingId: number,
  profileId: string,
): Promise<Record<string, unknown> | null> {
  const rows = await db.query(
    "SELECT * FROM scoring_runs WHERE posting_id = ? AND profile_id = ? ORDER BY id DESC LIMIT 1",
    [postingId, profileId],
  );
  return rows[0] ?? null;
}
