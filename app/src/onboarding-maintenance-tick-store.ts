// src/onboarding-maintenance-tick-store.ts — the owner of onboarding_maintenance_ticks: the last run / last error of each onboarding
// maintenance lane (supervisor heartbeat, metrics-retention). SQL only through DbDriver, standard SQL only.
import type { DbDriver } from "./db/driver.ts";

export interface MaintenanceTick { last_run_at: string; last_error: string | null }

export async function readMaintenanceTick(db: DbDriver, lane: string): Promise<MaintenanceTick | null> {
  return (await db.query<MaintenanceTick>("SELECT last_run_at, last_error FROM onboarding_maintenance_ticks WHERE lane = ?", [lane]))[0] ?? null;
}

export async function recordMaintenanceTick(db: DbDriver, lane: string, at: string, result: string | null, error: string | null): Promise<void> {
  await db.exec(
    `INSERT INTO onboarding_maintenance_ticks (lane, last_run_at, last_result, last_error) VALUES (?, ?, ?, ?)
     ON CONFLICT(lane) DO UPDATE SET last_run_at = excluded.last_run_at, last_result = excluded.last_result, last_error = excluded.last_error`,
    [lane, at, result, error]);
}
