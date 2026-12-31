// PostgreSQL persistence helpers used by the maintenance coordinator.
import type { DbDriver } from "./db/driver.ts";

export interface SchedulerJobRow {
  job_key: string;
  enabled: number;
}

export interface RunningOccurrenceRow {
  job_key: string;
  run_id: string | null;
  started_at: string | null;
}

export function readSchedulerJobs(db: DbDriver): Promise<SchedulerJobRow[]> {
  return db.query<SchedulerJobRow>(
    "SELECT module_key AS job_key, CASE WHEN desired = 'on' THEN 1 ELSE 0 END AS enabled FROM runtime_modules WHERE shape = 'scheduler'",
  );
}

export function readRunningOccurrences(db: DbDriver): Promise<RunningOccurrenceRow[]> {
  return db.query<RunningOccurrenceRow>(
    "SELECT job_key, run_id, started_at FROM scheduler_occurrences WHERE status = 'running'",
  );
}
