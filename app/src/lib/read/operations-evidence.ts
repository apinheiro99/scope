// lib/read/operations-evidence.ts - the evidence behind the Observability screen that no other reader has: the last SUCCESS of each
// scheduled job (not just its last run), the failed runs of the last week, and what each pipeline stage did in the last 24 hours.
import type { DbDriver } from "../../db/driver.ts";
import { ELIGIBLE_SQL } from "../../onboarding-eligibility-store.ts";
import { ACTIVE_RESUME_VERSION_SQL } from "../../resume-match/resume-store.ts";
import type { FailedRun, FlowStageEvidence } from "../operational/operations-overview.ts";

const HOUR_MS = 3_600_000;
export const FLOW_WINDOW_HOURS = 24;
export const FAILURE_WINDOW_DAYS = 7;

export async function readLastSuccessesAsync(db: DbDriver): Promise<Record<string, string>> {
  const rows = await db.query<{ job_key: string; at: string }>(
    "SELECT job_key, MAX(finished_at) AS at FROM scheduler_occurrences WHERE status = 'completed' AND finished_at IS NOT NULL GROUP BY job_key");
  return Object.fromEntries(rows.map((r) => [r.job_key, r.at]));
}

export async function readFailedRunsAsync(db: DbDriver, nowMs: number): Promise<FailedRun[]> {
  const since = new Date(nowMs - FAILURE_WINDOW_DAYS * 24 * HOUR_MS).toISOString();
  return db.query<FailedRun>(
    `SELECT job_key AS "jobKey", COALESCE(finished_at, started_at, scheduled_for) AS "failedAt", failure_class AS "failureClass", error_message AS "errorMessage"
     FROM scheduler_occurrences WHERE status = 'failed' AND scheduled_for >= ? ORDER BY scheduled_for DESC`, [since]);
}

type StageRow = { done: number | string; last_at: string | null; waiting: number | string; failed: number | string };

export async function readFlowAsync(db: DbDriver, nowMs: number): Promise<FlowStageEvidence[]> {
  const since = new Date(nowMs - FLOW_WINDOW_HOURS * HOUR_MS).toISOString();
  const stage = async (id: FlowStageEvidence["id"], sql: string, params: string[], measuresWaiting: boolean): Promise<FlowStageEvidence> => {
    const r = (await db.query<StageRow>(sql, params))[0];
    return { id, done: Number(r.done), lastAt: r.last_at, waiting: measuresWaiting ? Number(r.waiting) : null, failed: Number(r.failed) };
  };
  return Promise.all([
    stage("collected", "SELECT COUNT(*) FILTER (WHERE collected_at >= ?) AS done, MAX(collected_at) AS last_at, 0 AS waiting, 0 AS failed FROM intake_items", [since], false),
    stage("extracted",
      `SELECT COUNT(*) FILTER (WHERE status IN ('success','partial') AND updated_at >= ?) AS done,
              MAX(updated_at) FILTER (WHERE status IN ('success','partial')) AS last_at,
              COUNT(*) FILTER (WHERE status IN ('pending','running','retry')) AS waiting,
              COUNT(*) FILTER (WHERE status = 'failed' AND updated_at >= ?) AS failed FROM intake_items`, [since, since], true),
    stage("postings", "SELECT COUNT(*) FILTER (WHERE created_at >= ?) AS done, MAX(created_at) AS last_at, 0 AS waiting, 0 AS failed FROM postings", [since], false),
    stage("ranked",
      `SELECT COUNT(DISTINCT posting_id) FILTER (WHERE scored_at >= ?) AS done, MAX(scored_at) AS last_at,
              (SELECT COUNT(*) FROM postings p WHERE NOT EXISTS (SELECT 1 FROM posting_matches s WHERE s.posting_id = p.id AND s.resume_version_id = ${ACTIVE_RESUME_VERSION_SQL}) AND ${ELIGIBLE_SQL}) AS waiting,
              0 AS failed FROM posting_matches`, [since], true),
  ]);
}
