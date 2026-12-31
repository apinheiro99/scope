export const RUNTIME_SETTING_SEEDS = {
  scheduler_occurrences_retention_days: "14",
  intake_payload_retention_days: "30",
  backup_auto_enabled: "1",
  backup_daily_time: "01:00",
  backup_retention_days: "3",
  expired_auto_delete_grace_days: "7",
  stale_posting_max_age_days: "60",
} as const;

export type RuntimeSeedKey = keyof typeof RUNTIME_SETTING_SEEDS;
