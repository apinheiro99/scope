// persistence-role: data-operation — bounded intake retention policy read and compaction through the caller DbDriver
// src/intake-retention.ts — applies the intake payload retention policy (PO decision, Taiga SCOPE Story #197 /
// Task #230, Epic #186 invariant 5). Called by the jobs that drain the Unified Intake Queue, right after a
// drain, so the queue stays bounded without a job of its own. The period is a bootstrap-owned setting
// (`intake_payload_retention_days`): this module does not know its default, and a missing or invalid row is
// reported as an anomaly to the caller, never silently absorbed.
import type { DbDriver } from "./db/driver.ts";
import { compactConfirmedIntakePayloads } from "./intake-queue-store.ts";
import { RUNTIME_SETTING_SEEDS } from "./db/runtime-setting-seeds.ts";

export interface IntakeRetentionResult {
  retentionDays: number;
  cleared: number;
  /** The setting was missing or invalid and was restored from its bootstrap seed. */
  anomaly: boolean;
  repaired: boolean;
}

export async function applyIntakePayloadRetention(db: DbDriver, now: Date = new Date()): Promise<IntakeRetentionResult> {
  const key = "intake_payload_retention_days";
  const row = (await db.query<{ value: string }>("SELECT value FROM runtime_settings WHERE key = ?", [key]))[0];
  const days = Number(row?.value);
  const setting = Number.isInteger(days) && days > 0
    ? { days, anomaly: false, repaired: false }
    : await (async () => {
        const value = RUNTIME_SETTING_SEEDS.intake_payload_retention_days;
        const ts = now.toISOString();
        await db.exec(
          "INSERT INTO runtime_settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
          [key, value, ts],
        );
        return { days: Number(value), anomaly: true, repaired: true };
      })();
  const cleared = await compactConfirmedIntakePayloads(db, setting.days, now);
  return { retentionDays: setting.days, cleared, anomaly: setting.anomaly, repaired: setting.repaired };
}
