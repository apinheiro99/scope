// routes/maintenance.ts — database backup status, catalog and manual backup
// (Taiga SCOPE Story #284, Issues #281/#282). The coordinator runs in this
// API process, which stays up while schedulers and jobs are fenced; the
// operation state it reports lives in files outside PostgreSQL
// (src/maintenance/state.ts), so a status read never depends on the database.
import { logAdmissionRefused } from "../../maintenance/oplog.ts";
import type { FastifyInstance } from "fastify";
import { createBackup, listBackups } from "../../maintenance/backup.ts";
import { readScheduleState, scheduleStatus } from "../../maintenance/schedule.ts";
import { MaintenanceBusyError, currentOperation, readFence, resolveBackupDir } from "../../maintenance/state.ts";
import { getBackupSettingsAsync, setBackupSettingsAsync, validateBackupSettingsPatch, type BackupSettingsPatch } from "../../../lib/runtime-settings-store.ts";
import { closeDb, fencedByAnotherProcess, getDriver } from "../db.ts";
import { runtimeDatabaseTarget } from "../../db/driver.ts";
import { RestoreRefusedError, recoverInterruptedRestore, restoreBackup } from "../../maintenance/restore.ts";

const dbTarget = (): string => runtimeDatabaseTarget();

/** The /maintenance read model and the backup catalog, shared by the routes and the Config screen snapshot. */
export async function readMaintenanceStatus() {
  const fence = readFence();
  return {
    backupDir: resolveBackupDir(),
    fence: { active: fence.active, stale: fence.stale },
    operation: currentOperation(),
    // The schedule is read from the database; while another process holds the fence the API holds none.
    schedule: fence.active ? null : scheduleStatus(new Date(), await getBackupSettingsAsync(getDriver()), readScheduleState()),
  };
}
export function readBackupCatalog() {
  return { backupDir: resolveBackupDir(), backups: listBackups() };
}

export async function maintenanceRoutes(app: FastifyInstance) {
  app.get("/maintenance", async () => ({ status: "ok", data: await readMaintenanceStatus() }));

  // Backup configuration (schedule, time zone, retention). Written to runtime_settings, so it waits for the fence.
  app.patch<{ Body: BackupSettingsPatch }>("/maintenance/settings", async (req, reply) => {
    const patch = req.body ?? {};
    const problem = validateBackupSettingsPatch(patch);
    if (problem) {
      reply.code(400);
      return { status: "error", reason: problem };
    }
    const fence = readFence();
    if (fence.active) {
      logAdmissionRefused(fence.lock, "PATCH /maintenance/settings");
      reply.code(423);
      return { status: "error", reason: "database maintenance (backup or restore) is in progress; try again when it finishes" };
    }
    await setBackupSettingsAsync(getDriver(), patch);
    return { status: "ok", data: { schedule: scheduleStatus(new Date(), await getBackupSettingsAsync(getDriver()), readScheduleState()) } };
  });

  app.get("/maintenance/backups", async () => ({ status: "ok", data: readBackupCatalog() }));

  // Starts a manual backup and answers at once; progress and the outcome are read from GET /maintenance.
  app.post("/maintenance/backups", async (_req, reply) => {
    const pending = createBackup({ dbPath: dbTarget(), origin: "manual", retentionDays: (await getBackupSettingsAsync(getDriver())).retentionDays });
    const early = await Promise.race([pending.then(() => null, (e: unknown) => e), new Promise<undefined>((r) => setImmediate(() => r(undefined)))]);
    if (early instanceof MaintenanceBusyError) {
      reply.code(409);
      return { status: "error", reason: early.message, data: { operation: currentOperation() } };
    }
    if (early) {
      reply.code(500);
      return { status: "error", reason: (early as Error).message };
    }
    reply.code(202);
    return { status: "ok", data: { operation: currentOperation() } };
  });

  // Restore the whole database from a backup. The body must name the backup twice (the second time as a typed
  // confirmation) and acknowledge the data loss. Answers 202 at once; progress and the outcome are in GET /maintenance.
  app.post<{ Body: { name?: string; confirmName?: string; acknowledgeDataLoss?: boolean } }>("/maintenance/restore", async (req, reply) => {
    const { name, confirmName, acknowledgeDataLoss } = req.body ?? {};
    if (typeof name !== "string" || confirmName !== name || acknowledgeDataLoss !== true) {
      reply.code(400);
      return { status: "error", reason: "send name, the same value as confirmName, and acknowledgeDataLoss: true; restore replaces the whole database and loses every change made after the backup" };
    }
    const pending = restoreBackup({
      dbPath: dbTarget(),
      name,
      acknowledgeDataLoss,
      deps: { releaseConnections: closeDb, reopenConnections: () => void getDriver() },
    });
    const early = await Promise.race([pending.then(() => null, (e: unknown) => e), new Promise<undefined>((r) => setImmediate(() => r(undefined)))]);
    if (early instanceof MaintenanceBusyError) {
      reply.code(409);
      return { status: "error", reason: early.message, data: { operation: currentOperation() } };
    }
    if (early instanceof RestoreRefusedError) {
      reply.code(422);
      return { status: "error", reason: early.message };
    }
    if (early) {
      reply.code(500);
      return { status: "error", reason: (early as Error).message };
    }
    reply.code(202);
    return { status: "ok", data: { operation: currentOperation() } };
  });

  // Settles a restore whose process died (rolls back or removes the leftover) and lifts the fence.
  app.post("/maintenance/recover", async (_req, reply) => {
    try {
      return { status: "ok", data: await recoverInterruptedRestore(dbTarget()) };
    } catch (err) {
      reply.code(409);
      return { status: "error", reason: err instanceof Error ? err.message : String(err) };
    }
  });
}
