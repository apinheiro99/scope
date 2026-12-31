// src/maintenance/state.ts — exclusive maintenance lock, admission fence and
// durable operation state for database backup/restore (Taiga SCOPE Story
// #284, Issues #281/#282).
//
// Everything here lives in plain files OUTSIDE PostgreSQL, in the backup
// directory's `.state/` folder, on purpose: a restore replaces the database,
// so neither the fence nor the progress of an operation may depend on the
// database being replaced. The lock file is the fence: while it exists and
// its owner is alive, schedulers do not dispatch and child jobs refuse to
// start (see admitOrExit). It is created with O_EXCL, so two operations can
// never both hold it.
//
// The fence deliberately does NOT touch the runtime-control desired state: pausing for
// maintenance is a temporary suppression, never a configuration change, so
// what was disabled before stays disabled and what was enabled resumes.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { logAdmissionRefused } from "./oplog.ts";

/** How soon a fenced scheduler looks again. */
export const MAINTENANCE_RECHECK_MS = 15_000;

export type OperationKind = "backup" | "restore";
export type OperationOrigin = "manual" | "scheduled" | "seed" | "rescue";
export type OperationPhase =
  | "blocking-new-work"
  | "waiting-for-workers"
  | "stopping-workers"
  | "creating-backup"
  | "replacing-database"
  | "verifying"
  | "resuming"
  | "completed"
  | "failed";

export interface WorkerState {
  /** scheduler_jobs.job_key */
  job: string;
  label: string;
  /** runtime-control desired state (runtime_modules.desired) at the moment it was read; never modified by maintenance. */
  enabled: boolean;
  /** running = an occurrence or a job process is still working; paused = fenced and idle; disabled = not enabled. */
  state: "running" | "paused" | "disabled" | "resumed";
}

export interface OperationState {
  id: string;
  kind: OperationKind;
  origin: OperationOrigin;
  phase: OperationPhase;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  pid: number;
  workers: WorkerState[];
  /** Name of the artifact being produced / produced (without extension). */
  backupName: string | null;
  /** Measurable progress only (e.g. tables verified); null when there is no honest denominator. */
  progress: { done: number; total: number; unit: string } | null;
  /** Failure cause, set only when phase is "failed". */
  error: string | null;
  /** Non-fatal findings (e.g. a worker flag that changed during the operation). */
  warnings: string[];
  /** Backups removed by retention after this backup was published. */
  pruned: string[];
  /** Restore only: the verified rescue backup of the database as it was just before the restore. */
  rescueBackup: string | null;
}

export interface LockInfo {
  operationId: string;
  kind: OperationKind;
  origin: OperationOrigin;
  pid: number;
  startedAt: string;
}

export interface FenceStatus {
  /** True while schedulers and new jobs must not start. */
  active: boolean;
  /** The owner process is gone. A stale backup fence is released; a stale restore fence stays active until recovered. */
  stale: boolean;
  lock: LockInfo | null;
}

export class MaintenanceBusyError extends Error {
  readonly lock: LockInfo | null;
  constructor(lock: LockInfo | null) {
    super(
      lock
        ? `a ${lock.kind} (${lock.origin}) is already running: ${lock.operationId} since ${lock.startedAt}`
        : "a maintenance operation is already running",
    );
    this.name = "MaintenanceBusyError";
    this.lock = lock;
  }
}

/** Where backups, their manifests and the maintenance state live. Resolved per call so tests can point it at a temp dir. */
export function resolveBackupDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.SCOPE_BACKUP_DIR || path.join(os.homedir(), ".local", "share", "scope-backups");
}

export interface MaintenancePaths {
  dir: string;
  stateDir: string;
  lockFile: string;
  operationFile: string;
}

export function maintenancePaths(dir: string = resolveBackupDir()): MaintenancePaths {
  const stateDir = path.join(dir, ".state");
  return { dir, stateDir, lockFile: path.join(stateDir, "operation.lock"), operationFile: path.join(stateDir, "operation.json") };
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readLock(lockFile: string): { lock: LockInfo | null; exists: boolean } {
  let raw: string;
  try {
    raw = fs.readFileSync(lockFile, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { lock: null, exists: false };
    throw err;
  }
  try {
    const parsed = JSON.parse(raw) as LockInfo;
    if (typeof parsed.pid !== "number" || typeof parsed.operationId !== "string") throw new Error("malformed lock");
    return { lock: parsed, exists: true };
  } catch {
    // A lock we cannot read is treated as held: refusing to start is the conservative outcome.
    return { lock: null, exists: true };
  }
}

/** Reads the fence. Cheap and synchronous: schedulers call it every tick. */
export function readFence(dir: string = resolveBackupDir()): FenceStatus {
  const { lock, exists } = readLock(maintenancePaths(dir).lockFile);
  if (!exists) return { active: false, stale: false, lock: null };
  if (!lock) return { active: true, stale: true, lock: null };
  if (pidAlive(lock.pid)) return { active: true, stale: false, lock };
  // The owner died. A crashed backup changed nothing, so its fence can go; a crashed restore may have left the
  // database half replaced, so its fence stays until the restore recovery (Story #286) clears it.
  return { active: lock.kind === "restore", stale: true, lock };
}

export function maintenanceFenceActive(dir: string = resolveBackupDir()): boolean {
  return readFence(dir).active;
}

/**
 * Entry guard for job programs (manual starts). A job spawned by a scheduler already passed the scheduler's own
 * admission and is awaited by the drain, so the scheduler marks it with SCOPE_MAINTENANCE_ADMITTED=1.
 * Exit code 75 (EX_TEMPFAIL) tells the operator the job was refused, not that it failed.
 */
export function admitOrExit(jobLabel: string, env: NodeJS.ProcessEnv = process.env): void {
  if (env.SCOPE_MAINTENANCE_ADMITTED === "1") return;
  const fence = readFence();
  if (!fence.active) return;
  const by = fence.lock ? `${fence.lock.kind} ${fence.lock.operationId}` : "an unreadable maintenance lock";
  logAdmissionRefused(fence.lock, `job ${jobLabel}`);
  console.error(`[${jobLabel}] refused to start: database maintenance in progress (${by}). Try again when it finishes.`);
  process.exit(75);
}

export interface LockHandle {
  readonly info: LockInfo;
  /** Removes the lock only if it is still ours. */
  release(): void;
}

/** Takes the exclusive operation lock, or throws MaintenanceBusyError. */
export function acquireOperationLock(
  info: Omit<LockInfo, "pid" | "startedAt"> & { startedAt?: string },
  dir: string = resolveBackupDir(),
): LockHandle {
  const p = maintenancePaths(dir);
  ensureDir(p.dir);
  ensureDir(p.stateDir);
  const full: LockInfo = { ...info, pid: process.pid, startedAt: info.startedAt ?? new Date().toISOString() };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(p.lockFile, "wx", 0o600);
      try {
        fs.writeSync(fd, JSON.stringify(full));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return {
        info: full,
        release() {
          const current = readLock(p.lockFile).lock;
          if (current && current.operationId === full.operationId) fs.rmSync(p.lockFile, { force: true });
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const fence = readFence(dir);
      // Only a dead BACKUP owner is reclaimed here; anything else is busy.
      if (attempt === 0 && fence.stale && !fence.active) {
        fs.rmSync(p.lockFile, { force: true });
        continue;
      }
      throw new MaintenanceBusyError(fence.lock);
    }
  }
  throw new MaintenanceBusyError(readFence(dir).lock);
}

/** Atomic write (temp file + rename) so a reader never sees half a state document. */
export function writeOperationState(state: OperationState, dir: string = resolveBackupDir()): void {
  const p = maintenancePaths(dir);
  ensureDir(p.stateDir);
  const tmp = `${p.operationFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p.operationFile);
}

export function readOperationState(dir: string = resolveBackupDir()): OperationState | null {
  try {
    return JSON.parse(fs.readFileSync(maintenancePaths(dir).operationFile, "utf8")) as OperationState;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * The state a reader should show. If the recorded operation was left unfinished by a process that is gone
 * (crash), it is reported as failed instead of being shown as still running forever.
 */
export function currentOperation(dir: string = resolveBackupDir()): OperationState | null {
  const state = readOperationState(dir);
  if (!state) return null;
  const finished = state.phase === "completed" || state.phase === "failed";
  if (!finished && !pidAlive(state.pid)) {
    return {
      ...state,
      phase: "failed",
      finishedAt: state.finishedAt ?? state.updatedAt,
      error: state.error ?? "the process running this operation ended before it finished",
    };
  }
  return state;
}
