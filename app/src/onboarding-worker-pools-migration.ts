import type { DbDriver } from "./db/driver.ts";
import { DEFAULT_WORKER_MAX, ONBOARDING_WORKER_CLASSES, WORKER_MAX_SETTING_KEY } from "./onboarding-worker-policy.ts";

export const SPECIALIZED_WORKER_POOLS_SCHEMA_VERSION = 80;

export async function ensureSpecializedWorkerPoolsSchema(db: DbDriver, nowIso = new Date().toISOString()): Promise<void> {
  await db.transaction(async (tx) => {
    for (const kind of ONBOARDING_WORKER_CLASSES) {
      await tx.query(
        `INSERT INTO runtime_settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO NOTHING`,
        [WORKER_MAX_SETTING_KEY[kind], String(DEFAULT_WORKER_MAX[kind]), nowIso],
      );
    }
    await tx.query(`DELETE FROM runtime_settings WHERE key IN (
      'onboarding_pool_size',
      'onboarding_queue_priority_execution',
      'onboarding_queue_priority_discovery',
      'onboarding_queue_priority_heavy',
      'onboarding_queue_priority_retry'
    )`);
    await tx.query(
      "INSERT INTO db_migrations(version,name,applied_at) VALUES(80,'specialized_onboarding_worker_pools',?) ON CONFLICT(version) DO NOTHING",
      [nowIso],
    );
  });
}
