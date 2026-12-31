// lib/read/scheduler-occurrences.ts — read model for the latest recorded
// occurrence of a scheduler job, sourced from `scheduler_occurrences`
// (migration v16, Taiga #515). Moved out of routes/schedulers.ts (Task #17)
// — the row shape and query text are unchanged, only relocated.

export type OccurrenceRow = {
  scheduled_for: string;
  expected_by: string | null;
  status: string;
  started_at: string | null;
  finished_at: string | null;
  duration_ms: number | null;
  run_id: string | null;
  exit_code: number | null;
  error_message: string | null;
  failure_class: string | null;
  log_ref: string | null;
  updated_at: string;
};

import type { DbDriver } from "../../db/driver.ts";
export async function getLatestOccurrenceAsync(db: DbDriver, jobKey: string): Promise<OccurrenceRow | null> {
  return (await db.query<OccurrenceRow>(
    `SELECT scheduled_for, expected_by, status, started_at, finished_at, duration_ms, run_id, exit_code, error_message, failure_class, log_ref, updated_at
     FROM scheduler_occurrences WHERE job_key = ? ORDER BY scheduled_for DESC LIMIT 1`, [jobKey]))[0] ?? null;
}
