// persistence-role: store — restores runtime desired state and settles abandoned occurrences through the caller DbDriver
import type { DbDriver } from "./db/driver.ts";

export interface RestoreWorkerState { job: string; enabled: boolean }

export async function restoreRuntimeState(db: DbDriver, workers: readonly RestoreWorkerState[], ts: string): Promise<void> {
  await db.transaction(async (tx) => {
    for (const worker of workers) {
      await tx.exec("UPDATE runtime_modules SET desired = ?, desired_source = 'migration', desired_changed_at = ? WHERE module_key = ?", [worker.enabled ? "on" : "off", ts, worker.job]);
    }
    await tx.exec("UPDATE scheduler_occurrences SET status='failed', finished_at=?, exit_code=1, error_message=?, updated_at=? WHERE status='running'", [ts, "ended by database restore", ts]);
  });
}
