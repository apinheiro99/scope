// lib/scheduler-occurrence-store.ts — canonical writer for
// `scheduler_occurrences` (Taiga SCOPE Story #7 / Task #31, ADR-0035; `due`
// removed by this Task's closing addendum).
//
// The table (migration v16, rebuilt with a FK in migration v19, rebuilt
// again in v20 to drop `due` from its CHECK constraint) has one writer:
// `claimOccurrence` (a real execution attempt is about to start) and
// `markFinished` (that attempt exited). Nothing here infers state from a
// clock or a log — every write is the caller reporting its own real
// lifecycle event, matching the discipline `lib/scheduler-time.ts` already
// documents for `computeNextRun` (never persisted, never guessed).
//
// Canonical semantics (this Task's addendum, settled — not a Human
// Decision): `due` is not a persisted state. A disabled job or an
// out-of-window instant never creates a row at all — no occurrence, no
// operational log, no catch-up accrual for the disabled/out-of-window
// period. A row only ever exists for a real execution attempt, starting at
// `running`. Delay is derived, never a separate status: `scheduled_for`
// records when the run was due, `started_at` records when it actually
// began — a late `started_at` relative to `scheduled_for` (e.g. a catch-up
// run after downtime) is visible in the two timestamps without a `due`
// purgatory state in between. `failed` only ever follows a real attempted
// run that exited non-zero — mere lateness is never misclassified as an
// error.
//
// Idempotency: `claimOccurrence` is `INSERT ... ON CONFLICT(job_key,
// scheduled_for) DO NOTHING RETURNING id` — a scheduler restart or a
// catch-up sweep that re-ties into the same due instant never creates a
// second row or re-runs a job that already claimed that occurrence; the
// caller checks the returned claim before actually executing.
import type { DbDriver } from "../src/db/driver.ts";
import { isFailureClass, type FailureClass } from "../src/gmail-failure.ts";

export type OccurrenceStatus = "running" | "completed" | "failed";

export interface ClaimOccurrenceInput {
  jobKey: string;
  scheduledFor: string; // ISO8601 — the due instant, from lib/scheduler-time.ts
  runId: string;
  expectedBy?: string | null;
  /**
   * Runtime control (ADR-0075 RC-1/RC-6, Task #755): an admission predicate AND-ed into the claim statement, so the admission check and
   * the claim are ONE statement (a Stop that commits first refuses the claim; a claim that commits first is in-flight work). Absent =
   * the claim is unconditional, exactly as before.
   */
  admission?: { sql: string; params: (string | number)[] };
}

/**
 * Claims the occurrence at `(jobKey, scheduledFor)` for a real execution
 * attempt, inserting it directly at `running` with `started_at` set to now.
 * Only call this immediately before actually spawning the job's subprocess
 * — never on every tick regardless of enabled/window, since a row here IS
 * the fact "a real attempt started" (no separate `due` pre-write).
 *
 * Returns `true` if this call created the row (the caller should proceed to
 * run the job and eventually call `markFinished`), or `false` if a row for
 * this exact `(jobKey, scheduledFor)` already existed (a restart or re-tick
 * raced into the same due instant — the caller must NOT run the job again).
 */
export async function claimOccurrence(db: DbDriver, input: ClaimOccurrenceInput): Promise<boolean> {
  const now = new Date().toISOString();
  const rows = await db.query<{ id: number }>(
    `INSERT INTO scheduler_occurrences
       (job_key, scheduled_for, expected_by, status, started_at, run_id, created_at, updated_at)
     SELECT ?, ?, ?, 'running', ?, ?, ?, ? WHERE ${input.admission ? input.admission.sql : "TRUE"}
     ON CONFLICT(job_key, scheduled_for) DO NOTHING
     RETURNING id`,
    [input.jobKey, input.scheduledFor, input.expectedBy ?? null, now, input.runId, now, now, ...(input.admission ? input.admission.params : [])],
  );
  return rows.length > 0;
}

export interface MarkFinishedInput {
  jobKey: string;
  scheduledFor: string;
  exitCode: number;
  errorMessage?: string | null;
  logRef?: string | null;
  /** Why the run failed (Story #41); stored only for a non-zero exit, NULL otherwise. Must be a known FailureClass. */
  failureClass?: FailureClass | null;
}

/**
 * Transitions the occurrence at `(jobKey, scheduledFor)` to its terminal
 * state once the job's subprocess has exited — `completed` for exit 0,
 * `failed` otherwise. `duration_ms` is computed from the row's own
 * `started_at` (written by `markStarted`) to `finished_at`, in SQL, so it is
 * never subject to clock drift between two separate `Date.now()` reads in
 * this process.
 */
export async function markFinished(db: DbDriver, input: MarkFinishedInput): Promise<void> {
  const now = new Date().toISOString();
  const status: OccurrenceStatus = input.exitCode === 0 ? "completed" : "failed";
  if (input.failureClass != null && !isFailureClass(input.failureClass)) {
    throw new Error(`markFinished: unknown failureClass "${String(input.failureClass)}"`);
  }
  const failureClass = status === "failed" ? (input.failureClass ?? null) : null;
  await db.transaction(async (tx) => {
    const row = (await tx.query<{ started_at: string | null }>(
      "SELECT started_at FROM scheduler_occurrences WHERE job_key = ? AND scheduled_for = ?",
      [input.jobKey, input.scheduledFor],
    ))[0];
    const durationMs = row?.started_at ? Math.max(0, Date.parse(now) - Date.parse(row.started_at)) : null;
    await tx.exec(
      `UPDATE scheduler_occurrences
          SET status = ?,
              finished_at = ?,
              duration_ms = ?,
              exit_code = ?,
              error_message = ?,
              failure_class = ?,
              log_ref = ?,
              updated_at = ?
        WHERE job_key = ? AND scheduled_for = ?`,
      [status, now, durationMs, input.exitCode, input.errorMessage ?? null, failureClass, input.logRef ?? null, now, input.jobKey, input.scheduledFor],
    );
  });
}

export interface GcOldOccurrencesInput {
  jobKey: string;
  retentionDays: number;
  now?: Date;
  pageSize?: number;
}

/**
 * Deletes occurrences for `jobKey` older than `retentionDays` (measured on
 * `scheduled_for`, the due instant — Taiga SCOPE Story #7 / Task #32),
 * paginated so a large backlog never holds one long DELETE transaction.
 * `retentionDays` always comes from the caller (settings), never hardcoded here.
 *
 * Returns the total number of rows deleted.
 */
export async function gcOldOccurrences(db: DbDriver, input: GcOldOccurrencesInput): Promise<number> {
  const pageSize = input.pageSize ?? 500;
  const now = input.now ?? new Date();
  const cutoff = new Date(now.getTime() - input.retentionDays * 24 * 60 * 60 * 1000).toISOString();
  let totalDeleted = 0;
  for (;;) {
    const rows = await db.query<{ id: number }>(
      `SELECT id FROM scheduler_occurrences WHERE job_key = ? AND scheduled_for < ? ORDER BY id LIMIT ?`,
      [input.jobKey, cutoff, pageSize],
    );
    if (rows.length === 0) break;
    const placeholders = rows.map(() => "?").join(",");
    await db.exec(`DELETE FROM scheduler_occurrences WHERE id IN (${placeholders})`, rows.map((r) => r.id));
    totalDeleted += rows.length;
    if (rows.length < pageSize) break;
  }
  return totalDeleted;
}

/**
 * Removes a claimed-but-never-executed occurrence. Used when the job was
 * disabled between the claim and the child's own enabled check: per the
 * contract above, a disabled job leaves no row at all, so the run must not
 * count as `completed` (that would erase the last real failure and read as
 * Healthy). Only deletes a row still `running`, never a finished one.
 */
export async function discardOccurrence(db: DbDriver, input: { jobKey: string; scheduledFor: string }): Promise<void> {
  await db.exec(`DELETE FROM scheduler_occurrences WHERE job_key = ? AND scheduled_for = ? AND status = 'running'`, [input.jobKey, input.scheduledFor]);
}

export interface RunningOccurrence { scheduledFor: string; runId: string | null; startedAt: string | null }
export interface RecoveredOccurrence { scheduledFor: string; runId: string | null }

/** Message stored on an occurrence whose scheduler died before recording the outcome (Task #803, Issue #798). */
export const ORPHANED_OCCURRENCE_MESSAGE = "orphaned: the scheduler process ended before recording this occurrence's outcome (recovered by the next scheduler tick)";

/**
 * The ONE recovery owner for a crash between `claimOccurrence` and `markFinished` (Taiga SCOPE Task #803). Every `running` occurrence of `jobKey` for
 * which `isLive` answers false is settled explicitly as `failed` (exit_code NULL: no exit code was ever observed, so none is invented; never
 * `completed`), keeping its identity (job_key, scheduled_for, run_id) so the unique claim still prevents a second execution of that due instant.
 * It never deletes the row and never re-runs the work. The UPDATE re-checks `status = 'running'`, so a live scheduler that finishes in the meantime
 * wins and a second recovery is a no-op (idempotent). Liveness is decided by the caller from process evidence, not from this table.
 */
export async function recoverOrphanedOccurrences(
  db: DbDriver,
  input: { jobKey: string; isLive: (row: RunningOccurrence) => boolean; now?: Date },
): Promise<RecoveredOccurrence[]> {
  const now = (input.now ?? new Date()).toISOString();
  const running = await db.query<{ scheduled_for: string; run_id: string | null; started_at: string | null }>(
    "SELECT scheduled_for, run_id, started_at FROM scheduler_occurrences WHERE job_key = ? AND status = 'running' ORDER BY scheduled_for",
    [input.jobKey],
  );
  const recovered: RecoveredOccurrence[] = [];
  for (const r of running) {
    if (input.isLive({ scheduledFor: r.scheduled_for, runId: r.run_id, startedAt: r.started_at })) continue;
    const durationMs = r.started_at ? Math.max(0, Date.parse(now) - Date.parse(r.started_at)) : null;
    const done = await db.query<{ id: number }>(
      `UPDATE scheduler_occurrences
          SET status = 'failed', finished_at = ?, error_message = ?, updated_at = ?, duration_ms = ?
        WHERE job_key = ? AND scheduled_for = ? AND status = 'running' RETURNING id`,
      [now, ORPHANED_OCCURRENCE_MESSAGE, now, durationMs, input.jobKey, r.scheduled_for],
    );
    if (done.length > 0) recovered.push({ scheduledFor: r.scheduled_for, runId: r.run_id });
  }
  return recovered;
}
