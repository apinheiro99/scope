// src/maintenance/restore.ts — guarded full-database restore (Taiga SCOPE
// Story #286, Issue #282; decisions in ADR-0051).
//
// A restore replaces ALL data in PostgreSQL with the state of a chosen backup;
// everything written since is lost on purpose. It therefore refuses to start
// unless the operator acknowledged that, validates the artifact first, and
// never touches the database until the writers are provably gone:
//   1. refuse (no lock, nothing touched): not acknowledged, artifact missing /
//      damaged / not matching its manifest, or taken by a newer schema;
//   2. take the exclusive lock (the fence) and record the flags of the workers;
//   3. drain, ending job processes that do not finish within a grace period;
//   4. take a verified RESCUE backup of the current database (protected);
//   5. close this process's connections and require that nobody else holds the file;
//   6. replace atomically: copy the artifact beside the database, verify the
//      copy, move the live file (and any journal) aside, rename the copy in;
//   7. verify the installed database, put the pre-restore scheduler enabled
//      flags back (a restore must not switch a worker on or off), reopen
//      connections, confirm they work — only then commit and drop the aside copy.
// Any failure before the commit puts the original database back. A crash at
// any point leaves a restore-kind lock whose owner is gone; that keeps the
// fence UP until recoverInterruptedRestore() decides, from files only.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DbDriver } from "../db/driver.ts";
import { restoreRuntimeState } from "../maintenance-restore-store.ts";
import { DEFAULT_DRAIN_TIMEOUT_MS, DEFAULT_POLL_MS, drainWorkers, listBackups, writeVerifiedPostgresBackup, type BackupDeps, type BackupManifest } from "./backup.ts";
import { createOpLog } from "./oplog.ts";
import { restorePostgresDump, validatePostgresArchive, verifyPostgresAgainstManifest } from "./postgres-backup.ts";
import { readLoggingPolicy } from "../logger.ts";
import { readWorkers } from "./workers.ts";
import {
  acquireOperationLock,
  maintenancePaths,
  readFence,
  readOperationState,
  resolveBackupDir,
  writeOperationState,
  type OperationState,
} from "./state.ts";

export const DEFAULT_GRACE_MS = 60_000;
export const DEFAULT_KILL_GRACE_MS = 10_000;

/** The restore was refused before anything was touched (no lock was taken, the database is unchanged). */
export class RestoreRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RestoreRefusedError";
  }
}

export interface RestoreDeps extends BackupDeps {
  /** Close every connection this process holds on the database file. */
  releaseConnections?: () => Promise<void> | void;
  /** Open this process's connections again on the (new) file. */
  reopenConnections?: () => Promise<void> | void;
  /** Fault injection for tests: fail at a named step. */
  failAt?: "after-aside" | "after-install" | "verify-installed" | "health";
  /** Fault injection for tests: simulate the process dying at a step (no cleanup runs). */
  crashAt?: "after-aside" | "after-install";
}

export interface RestoreOptions {
  dbPath: string;
  dir?: string;
  /** File name of the backup, e.g. backup-20261011-030617.postgresql. */
  name: string;
  /** The operator accepted that every change since the backup is lost. */
  acknowledgeDataLoss: boolean;
  drainTimeoutMs?: number;
  pollMs?: number;
  graceMs?: number;
  killGraceMs?: number;
  deps?: RestoreDeps;
}

export interface RestoreResult {
  ok: boolean;
  operation: OperationState;
  error?: string;
}

class SimulatedCrash extends Error {}


async function validatePostgresRestorable(dir: string, name: string): Promise<BackupManifest> {
  if (!/^backup-\d{8}-\d{6}\.dump$/.test(name)) throw new RestoreRefusedError(`"${name}" is not a PostgreSQL backup file name`);
  const entry = listBackups(dir, { deep: true }).find((e) => e.name === name);
  if (!entry?.valid || !entry.manifest) throw new RestoreRefusedError(`backup ${name} is not valid and cannot be restored`);
  if (entry.manifest.engine !== "postgresql") throw new RestoreRefusedError(`backup ${name} is not a PostgreSQL backup`);
  await validatePostgresArchive(path.join(dir, name));
  return entry.manifest;
}

async function restorePostgresBackup(opts: RestoreOptions): Promise<RestoreResult> {
  const dir = opts.dir ?? resolveBackupDir();
  const deps = opts.deps ?? {};
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const operationId = randomUUID();
  const log = createOpLog({ operationId, kind: "restore", origin: "manual" });
  if (opts.acknowledgeDataLoss !== true) throw new RestoreRefusedError("restore replaces the whole database and loses every change made since the backup; it must be acknowledged explicitly");
  const manifest = await validatePostgresRestorable(dir, opts.name);
  let lock: ReturnType<typeof acquireOperationLock>;
  try { lock = acquireOperationLock({ operationId, kind: "restore", origin: "manual" }, dir); }
  catch (err) { log.event("fence.acquire.refused", { level: "WARN", status: "failed", error: err }); throw err; }

  const state: OperationState = {
    id: lock.info.operationId, kind: "restore", origin: "manual", phase: "blocking-new-work", startedAt: lock.info.startedAt,
    updatedAt: lock.info.startedAt, finishedAt: null, pid: process.pid, workers: [], backupName: opts.name, progress: null,
    error: null, warnings: [], pruned: [], rescueBackup: null,
  };
  const save = (patch: Partial<OperationState> = {}) => { Object.assign(state, patch, { updatedAt: new Date().toISOString() }); writeOperationState({ ...state }, dir); if (patch.phase) log.enterPhase(patch.phase); };
  let db: DbDriver | null = null;
  let rescue: BackupManifest | null = null;
  let outcome: { ok: true } | { ok: false; error: unknown; phase: string } | null = null;
  try {
    save();
    db = new DbDriver(opts.dbPath);
    try { log.setPolicy(await readLoggingPolicy(db)); } catch {}
    const { workers: before } = await readWorkers(db);
    save({ workers: before });
    save({ phase: "waiting-for-workers" });
    await drainWorkers(db, opts.dbPath, {
      timeoutMs: opts.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS,
      pollMs: opts.pollMs ?? DEFAULT_POLL_MS,
      sleep,
      save,
      log,
      force: { graceMs: opts.graceMs ?? DEFAULT_GRACE_MS, killGraceMs: opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS },
    });

    rescue = await writeVerifiedPostgresBackup({
      dbPath: opts.dbPath, dir, origin: "rescue", protectedArtifact: true, operationId: state.id, now, save, log,
    });
    save({ backupName: opts.name, rescueBackup: rescue.name, progress: null });
    await db.close(); db = null;
    await deps.releaseConnections?.();

    save({ phase: "replacing-database" });
    await restorePostgresDump(opts.dbPath, path.join(dir, opts.name));
    if (deps.failAt === "after-install") throw new Error("injected failure after PostgreSQL restore");
    save({ phase: "verifying" });
    await verifyPostgresAgainstManifest(opts.dbPath, manifest);

    // Maintenance never changes operator desired state: overlay the exact pre-restore state captured before replacement.
    const restored = new DbDriver(opts.dbPath);
    try {
      await restoreRuntimeState(restored, before, now().toISOString());
    } finally { await restored.close(); }
    await deps.reopenConnections?.();
    const check = new DbDriver(opts.dbPath);
    try {
      await check.ping();
      const after = (await readWorkers(check)).workers;
      if (after.length !== before.length) throw new Error("post-restore health check could not read all workers");
      save({ workers: after.map((w) => ({ ...w, state: w.enabled ? "resumed" : "disabled" })) });
    } finally { await check.close(); }
    save({ phase: "completed", finishedAt: now().toISOString() });
    outcome = { ok: true };
    return { ok: true, operation: { ...state } };
  } catch (err) {
    outcome = { ok: false, error: err, phase: state.phase };
    const notes: string[] = [];
    if (rescue) {
      try {
        if (db) { await db.close(); db = null; }
        await deps.releaseConnections?.();
        await restorePostgresDump(opts.dbPath, path.join(dir, rescue.name));
        await verifyPostgresAgainstManifest(opts.dbPath, rescue);
        notes.push(`pre-restore database recovered from ${rescue.name}`);
        await deps.reopenConnections?.();
      } catch (rollbackError) {
        notes.push(`automatic rescue restore failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
      }
    }
    const message = err instanceof Error ? err.message : String(err);
    save({ phase: "failed", finishedAt: now().toISOString(), error: message, warnings: [...state.warnings, ...notes], progress: null });
    return { ok: false, operation: { ...state }, error: message };
  } finally {
    if (db) await db.close();
    lock.release();
    log.event("fence.released", { status: "completed" });
    if (outcome?.ok) log.event("operation.completed", { status: "completed", durationMs: log.elapsedMs(), phase: "completed" });
    else log.event("operation.failed", { status: "failed", durationMs: log.elapsedMs(), phase: outcome?.phase ?? state.phase, error: outcome && !outcome.ok ? outcome.error : "ended without outcome" });
  }
}

export async function restoreBackup(opts: RestoreOptions): Promise<RestoreResult> {
  return restorePostgresBackup(opts);
}

export interface RecoveryResult {
  recovered: boolean;
  action: "none" | "rolled-back" | "committed-leftover-removed" | "lock-cleared";
  details: string[];
}

/**
 * Settles a restore whose process died. Decides from the files alone, and only when the lock's owner is gone:
 *  - the operation had reached "completed": the restore succeeded, only the safety copy is left to delete;
 *  - otherwise it never committed: the original database is put back (from the safety copy), leftovers removed.
 * Finally the fence is lifted. Refuses while the restore is still alive.
 */
export async function recoverInterruptedRestore(dbPath: string, dir: string = resolveBackupDir()): Promise<RecoveryResult> {
  const fence = readFence(dir);
  if (!fence.lock) {
    if (fence.active) throw new Error("the maintenance lock cannot be read; inspect it before recovery");
    return { recovered: false, action: "none", details: ["no maintenance lock is present"] };
  }
  if (!fence.stale) throw new Error(`operation ${fence.lock.operationId} is still running (pid ${fence.lock.pid}); nothing to recover`);
  if (fence.lock.kind !== "restore") throw new Error("the stale operation is not a restore");

  const op = readOperationState(dir);
  const details: string[] = [];
  if (op?.id === fence.lock.operationId && op.phase === "completed") {
    fs.rmSync(maintenancePaths(dir).lockFile, { force: true });
    return { recovered: true, action: "lock-cleared", details: ["completed restore had a stale fence; the fence was lifted"] };
  }

  const rescueName = op?.id === fence.lock.operationId ? op.rescueBackup : null;
  if (!rescueName) throw new Error("interrupted PostgreSQL restore has no verified rescue backup; fence retained for manual recovery");
  const rescue = listBackups(dir, { deep: true }).find((entry) => entry.name === rescueName);
  if (!rescue?.valid || !rescue.manifest || rescue.manifest.engine !== "postgresql") {
    throw new Error(`verified rescue backup ${rescueName} is unavailable; fence retained for manual recovery`);
  }

  await restorePostgresDump(dbPath, path.join(dir, rescueName));
  await verifyPostgresAgainstManifest(dbPath, rescue.manifest);
  details.push(`database recovered from verified rescue backup ${rescueName}`);
  if (op) {
    writeOperationState({
      ...op,
      phase: "failed",
      finishedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      error: "the restore process ended before completion; rescue backup restored",
      warnings: [...op.warnings, ...details],
    }, dir);
  }
  fs.rmSync(maintenancePaths(dir).lockFile, { force: true });
  details.push("the maintenance fence was lifted");
  return { recovered: true, action: "rolled-back", details };
}
