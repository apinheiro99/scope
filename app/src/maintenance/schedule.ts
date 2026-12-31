// src/maintenance/schedule.ts — the automatic daily backup (Taiga SCOPE
// Story #285, Issue #281). Runs inside the API process, which stays up while
// everything else is fenced. Time arithmetic is the canonical
// lib/scheduler-time.ts (daily mode, IANA time zone, DST-correct).
//
// One scheduled backup per local calendar day. Whether that day's backup
// already happened is recorded in .state/schedule.json under the backup
// directory — outside PostgreSQL on purpose, so a restore (which rolls the
// database back) can neither repeat a backup that already ran nor skip one.
// Semantics:
//   - due: now is at or after today's configured time (local to the zone);
//   - catch-up: if the process was down at that time, the backup runs when
//     it is back, once; older missed days are not backfilled;
//   - dedup: the day key, not the clock time, so editing the time after the
//     day's backup ran does not run a second one, and a restart repeats nothing;
//   - failure: up to MAX_ATTEMPTS attempts, RETRY_MS apart, each counted;
//     a refused attempt because another operation holds the fence is not counted.
import fs from "node:fs";
import path from "node:path";
import { systemDay } from "../system-time.ts";
import { computeNextDailyRun, computeScheduledOccurrenceAt } from "../../lib/scheduler-time.ts";
import type { BackupSettings } from "../../lib/runtime-settings-store.ts";
import { createBackup, type BackupResult } from "./backup.ts";
import { createOpLog } from "./oplog.ts";
import { MaintenanceBusyError, maintenancePaths, resolveBackupDir } from "./state.ts";

export const MAX_ATTEMPTS = 3;
export const RETRY_MS = 30 * 60_000;
export const TICK_MS = 60_000;
const KEEP_DAYS = 30;

export interface OccurrenceRecord {
  /** Instant the day's backup was due (UTC ISO). */
  scheduledFor: string;
  status: "running" | "completed" | "failed";
  attempts: number;
  lastAttemptAt: string;
  pid: number;
  backupName: string | null;
  error: string | null;
}

export interface ScheduleState {
  /** Keyed by local day (YYYY-MM-DD in the configured zone). */
  days: Record<string, OccurrenceRecord>;
}

export function scheduleFile(dir: string = resolveBackupDir()): string {
  return path.join(maintenancePaths(dir).stateDir, "schedule.json");
}

export function readScheduleState(dir: string = resolveBackupDir()): ScheduleState {
  try {
    const parsed = JSON.parse(fs.readFileSync(scheduleFile(dir), "utf8")) as ScheduleState;
    return parsed && typeof parsed.days === "object" && parsed.days ? parsed : { days: {} };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { days: {} };
    // An unreadable file is not "no history": surface it instead of silently repeating backups.
    throw new Error(`schedule state is unreadable (${(err as Error).message}); fix or remove ${scheduleFile(dir)}`);
  }
}

function writeScheduleState(state: ScheduleState, dir: string): void {
  const days = Object.keys(state.days).sort().slice(-KEEP_DAYS);
  const trimmed: ScheduleState = { days: Object.fromEntries(days.map((d) => [d, state.days[d]])) };
  const file = scheduleFile(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(trimmed, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** The local calendar day (YYYY-MM-DD) of `instant` on the server/container clock. */
export function dayKey(instant: Date): string {
  return systemDay(instant);
}

export interface DueDecision {
  due: boolean;
  day: string;
  scheduledFor: string;
  reason: "not-enabled" | "not-yet" | "already-done" | "attempts-exhausted" | "retry-later" | "due";
}

export function evaluateDue(now: Date, settings: BackupSettings, state: ScheduleState): DueDecision {
  const scheduledFor = computeScheduledOccurrenceAt(now, settings.dailyTime);
  const day = dayKey(now);
  const base = { day, scheduledFor };
  if (!settings.autoEnabled) return { ...base, due: false, reason: "not-enabled" };
  if (now.getTime() < Date.parse(scheduledFor)) return { ...base, due: false, reason: "not-yet" };
  const rec = state.days[day];
  if (!rec) return { ...base, due: true, reason: "due" };
  if (rec.status === "completed") return { ...base, due: false, reason: "already-done" };
  if (rec.attempts >= MAX_ATTEMPTS && !(rec.status === "running" && rec.pid !== process.pid)) return { ...base, due: false, reason: "attempts-exhausted" };
  // A 'running' record from another process is a run that died with it: retry at once.
  if (rec.status === "running" && rec.pid !== process.pid) return { ...base, due: true, reason: "due" };
  if (rec.status === "running") return { ...base, due: false, reason: "retry-later" };
  return now.getTime() - Date.parse(rec.lastAttemptAt) >= RETRY_MS ? { ...base, due: true, reason: "due" } : { ...base, due: false, reason: "retry-later" };
}

export interface ScheduleStatus {
  autoEnabled: boolean;
  dailyTime: string;
  retentionDays: number;
  /** Next scheduled instant, or null when automatic backup is off. */
  nextRunAt: string | null;
  /** Today's record on the server clock, if any. */
  today: OccurrenceRecord | null;
  repairedKeys: string[];
}

export function scheduleStatus(now: Date, settings: BackupSettings, state: ScheduleState): ScheduleStatus {
  const decision = evaluateDue(now, settings, state);
  const rec = state.days[decision.day] ?? null;
  // Today's slot counts as the next run only while it is still ahead or still owed; otherwise tomorrow's.
  const owed = settings.autoEnabled && (decision.reason === "due" || decision.reason === "retry-later");
  const nextRunAt = !settings.autoEnabled
    ? null
    : owed
      ? new Date(Math.max(now.getTime(), rec ? Date.parse(rec.lastAttemptAt) + RETRY_MS : now.getTime())).toISOString()
      : computeNextDailyRun(now, { mode: "daily", dailyTime: settings.dailyTime }).toISOString();
  return {
    autoEnabled: settings.autoEnabled,
    dailyTime: settings.dailyTime,
    retentionDays: settings.retentionDays,
    nextRunAt,
    today: rec,
    repairedKeys: settings.repairedKeys,
  };
}

export type TickOutcome = "idle" | "completed" | "failed" | "busy";

export interface ScheduleDeps {
  now?: () => Date;
  getSettings: () => BackupSettings | Promise<BackupSettings>;
  dbPath: string;
  dir?: string;
  backup?: (opts: Parameters<typeof createBackup>[0]) => Promise<BackupResult>;
  /** Admission gate checked before any database-backed setting read. */
  fenceActive?: () => boolean;
}

/** One scheduler pass: runs the day's backup if it is due. Never throws for an operational failure. */
export async function runScheduleTick(deps: ScheduleDeps): Promise<TickOutcome> {
  const dir = deps.dir ?? resolveBackupDir();
  if (deps.fenceActive?.()) return "busy";
  const now = (deps.now ?? (() => new Date()))();
  const settings = await deps.getSettings();
  const state = readScheduleState(dir);
  const decision = evaluateDue(now, settings, state);
  if (!decision.due) return "idle";

  const previous = state.days[decision.day];
  const attempts = (previous?.attempts ?? 0) + 1;
  const record: OccurrenceRecord = {
    scheduledFor: decision.scheduledFor,
    status: "running",
    attempts,
    lastAttemptAt: now.toISOString(),
    pid: process.pid,
    backupName: null,
    error: null,
  };
  state.days[decision.day] = record;
  writeScheduleState(state, dir);

  const jobId = `backup-schedule:${decision.day}`;
  const log = createOpLog({ operationId: `${jobId}:attempt-${attempts}`, kind: "backup-schedule", origin: "scheduled", jobId });
  log.event("schedule.attempt.started", { status: "started", metadata: { day: decision.day, attempt: attempts, maxAttempts: MAX_ATTEMPTS, scheduledFor: decision.scheduledFor } });
  const attemptStart = Date.now();

  let result: BackupResult;
  try {
    result = await (deps.backup ?? createBackup)({ dbPath: deps.dbPath, dir, origin: "scheduled", retentionDays: settings.retentionDays, jobId });
  } catch (err) {
    if (err instanceof MaintenanceBusyError) {
      log.event("schedule.attempt.busy", { level: "WARN", status: "skipped", durationMs: Date.now() - attemptStart, message: "another operation holds the fence; this attempt is not counted", metadata: { heldBy: err.lock?.operationId ?? null } });
      // Another operation holds the fence: nothing was attempted, so this attempt is not counted.
      if (previous) state.days[decision.day] = previous;
      else delete state.days[decision.day];
      writeScheduleState(state, dir);
      return "busy";
    }
    record.status = "failed";
    record.error = err instanceof Error ? err.message : String(err);
    log.event("schedule.attempt.failed", { status: "failed", durationMs: Date.now() - attemptStart, error: err, metadata: { attempt: attempts, retryInMs: attempts < MAX_ATTEMPTS ? RETRY_MS : null } });
    state.days[decision.day] = record;
    writeScheduleState(state, dir);
    return "failed";
  }
  log.event(result.ok ? "schedule.attempt.completed" : "schedule.attempt.failed", {
    status: result.ok ? "completed" : "failed",
    durationMs: Date.now() - attemptStart,
    error: result.ok ? undefined : (result.error ?? "backup failed"),
    metadata: { attempt: attempts, backupOperationId: result.operation.id, backup: result.manifest?.name ?? null, retryInMs: !result.ok && attempts < MAX_ATTEMPTS ? RETRY_MS : null },
  });
  record.status = result.ok ? "completed" : "failed";
  record.backupName = result.manifest?.name ?? null;
  record.error = result.ok ? null : (result.error ?? "backup failed");
  state.days[decision.day] = record;
  writeScheduleState(state, dir);
  return result.ok ? "completed" : "failed";
}

/** Starts the in-process loop. The returned function stops it. */
export function startBackupScheduler(deps: ScheduleDeps & { onError?: (err: unknown) => void }): () => void {
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    runScheduleTick(deps)
      .catch((err) => deps.onError?.(err))
      .finally(() => {
        running = false;
      });
  };
  const timer = setInterval(tick, TICK_MS);
  timer.unref();
  tick();
  return () => clearInterval(timer);
}
