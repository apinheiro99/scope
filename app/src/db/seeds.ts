export const CURRENT_SCHEMA_VERSION = 83;

export const RETRIEVAL_RETRY_SEED: ReadonlyArray<readonly [string, string]> = [
  ["retrieval_retry_backoff_minutes", "1,2,5,10,20,40,60,120"],
  ["retrieval_retry_max_interval_minutes", "120"],
  ["retrieval_retry_max_attempts", "12"],
  ["retrieval_retry_horizon_hours", "24"],
  ["retrieval_retry_batch_size", "10"],
  ["retrieval_retry_http_timeout_ms", "15000"],
  ["retrieval_retry_browser_timeout_ms", "30000"],
  ["retrieval_retry_browser_hydration_ms", "5000"],
  ["retrieval_retry_mismatch_action", "delete"],
  ["retrieval_retry_max_parallel_lanes", "8"],
  ["retrieval_retry_cycle_budget_minutes", "10"],
  ["retrieval_retry_not_found_confirmations", "2"],
  ["retrieval_retry_throttle_jitter_percent", "20"],
  ["retrieval_retry_board_run_cap", "2"],
  ["retrieval_retry_fair_window_factor", "10"],
  ["retrieval_retry_expired_recheck_interval_hours", "24"],
  ["retrieval_retry_expired_recheck_batch", "5"],
  ["retrieval_retry_revalidation_interval_hours", "72"],
  ["retrieval_retry_revalidation_batch", "3"],
  ["retrieval_retry_revalidation_confirmations", "2"],
];

export const PROVIDER_ONBOARDING_SEED: ReadonlyArray<readonly [string, string]> = [
  ["provider_onboarding_gate_enabled", "1"],
  ["provider_onboarding_downgrade_boards", "3"],
  ["provider_onboarding_downgrade_window_hours", "24"],
];
