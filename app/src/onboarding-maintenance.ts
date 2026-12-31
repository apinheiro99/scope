// Canonical schedule metadata for maintenance work hosted by the onboarding worker classes.
import type { DbDriver } from "./db/driver.ts";

export const MAINTENANCE_LANES = {
  "maintenance:expired-recheck": "retrieval_retry_expired_recheck_interval_hours",
  "maintenance:revalidation": "retrieval_retry_revalidation_interval_hours",
  "maintenance:discovery": "onboarding_discovery_interval_hours",
  "maintenance:reprobe": "onboarding_reprobe_interval_hours",
  "maintenance:strategy-health": "onboarding_strategy_health_interval_hours",
} as const;
const DEFAULT_HOURS: Record<MaintenanceLane, number> = {
  "maintenance:expired-recheck": 24,
  "maintenance:revalidation": 72,
  "maintenance:discovery": 6,
  "maintenance:reprobe": 6,
  "maintenance:strategy-health": 1,
};
export type MaintenanceLane = keyof typeof MAINTENANCE_LANES;
export type MaintenanceRunners = Partial<Record<MaintenanceLane, () => Promise<unknown>>>;
export interface MaintenanceStatus { due: boolean; lastRunAt: string | null; nextDueAt: string | null; hours: number; lastError: string | null }

export async function maintenanceDue(db: DbDriver, lane: MaintenanceLane, nowIso: string): Promise<MaintenanceStatus> {
  const row = (await db.query<{ value: string }>("SELECT value FROM runtime_settings WHERE key = ?", [MAINTENANCE_LANES[lane]]))[0];
  const raw = Number(row?.value);
  const hours = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_HOURS[lane];
  const tick = (await db.query<{ last_run_at: string; last_error: string | null }>("SELECT last_run_at, last_error FROM onboarding_maintenance_ticks WHERE lane = ?", [lane]))[0];
  if (!tick) return { due: true, lastRunAt: null, nextDueAt: null, hours, lastError: null };

  if (lane === "maintenance:revalidation") {
    // Revalidation timing is posting-owned. The 72h setting means "when this posting is next due", not
    // "sleep the whole maintenance lane for 72h after processing one bounded batch". Keep offering the lane
    // while any eligible schedule is due; otherwise expose the earliest persisted posting due time.
    const [work] = await db.query<{ next_due: string | null; missing: number }>(
      `SELECT MIN(rv.next_liveness_check) AS next_due,
              COUNT(*) FILTER (WHERE rv.posting_id IS NULL) AS missing
         FROM postings p
         LEFT JOIN posting_revalidation rv ON rv.posting_id = p.id
        WHERE p.queue_state = 'pending' AND p.onboarding_hold IS NULL
          AND EXISTS (SELECT 1 FROM posting_sources ps WHERE ps.posting_id = p.id)
          AND NOT EXISTS (SELECT 1 FROM retrieval_retries rr WHERE rr.posting_id = p.id)`,
    );
    const due = Number(work?.missing ?? 0) > 0 || (!!work?.next_due && work.next_due <= nowIso);
    return { due, lastRunAt: tick.last_run_at, nextDueAt: Number(work?.missing ?? 0) > 0 ? nowIso : work?.next_due ?? null, hours, lastError: tick.last_error };
  }

  const nextDueAt = new Date(Date.parse(tick.last_run_at) + hours * 3_600_000).toISOString();
  return { due: nextDueAt <= nowIso, lastRunAt: tick.last_run_at, nextDueAt, hours, lastError: tick.last_error };
}
