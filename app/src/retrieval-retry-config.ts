// persistence-role: store — owner of its tables; every statement goes through DbDriver / the caller connection
// src/retrieval-retry-config.ts — the retrieval retry policy, read from the canonical configuration (runtime_settings).
// Taiga SCOPE Story #495 / Task #496, Atlas ADR-0062, ADR-0057: no operational value is a literal here or in the worker.
// The initial values are seeded by migration v32 (RETRIEVAL_RETRY_SEED); a missing row is repaired by re-running that seed,
// a present-but-invalid row is a configuration error and is reported by key, never replaced by an in-memory default.
import type { DbDriver } from "./db/driver.ts";
import { RETRIEVAL_RETRY_SEED } from "./db/seeds.ts";
import { RUNTIME_SETTING_SEEDS } from "./db/runtime-setting-seeds.ts";

export const MISMATCH_ACTIONS = ["keep", "delete"] as const;
export type MismatchAction = (typeof MISMATCH_ACTIONS)[number];

export interface RetryPolicy {
  /** Escalating minutes used by rate-limit posting backoff and content-hold repair; ordinary retrieval failures use the ADR-0083 15-second baseline. */
  backoffMinutes: number[];
  maxIntervalMinutes: number;
  maxAttempts: number;
  horizonHours: number;
  batchSize: number;
  /** Executor limits of the retrieval ladder stages the worker runs. */
  httpTimeoutMs: number;
  browserTimeoutMs: number;
  browserHydrationMs: number;
  mismatchAction: MismatchAction;
  /** Lanes that run at the same time in one cycle (the backlog spans hundreds of hosts). */
  maxParallelLanes: number;
  /** A cycle stops starting new lanes after this many minutes; lanes already started finish their batch. */
  cycleBudgetMinutes: number;
  /** Consecutive HTTP 404 answers that turn a posting into proven-expired (HTTP 410 proves it at once). */
  notFoundConfirmations: number;
  /** +-percent spread applied to throttled posting backoff so retries do not move in lockstep (0 = none). */
  throttleJitterPercent: number;
  /** Most consecutive items of ONE board a lane may take in a row; a board cannot monopolise the lane. */
  boardRunCap: number;
  /** Ready records examined per batch slot when choosing fairly across boards (window = batch size x this). */
  fairWindowFactor: number;
  /** Hours between two rechecks of one Expired row below the auto-delete certainty (Task #664). */
  expiredRecheckIntervalHours: number;
  /** Most Expired rows one lane rechecks per cycle. */
  expiredRecheckBatch: number;
  /** Hours between two revalidations of one verified posting (Task #665). */
  revalidationIntervalHours: number;
  /** Most verified postings one lane revalidates per cycle. */
  revalidationBatch: number;
  /** Consecutive proven-expiry reads before a verified posting enters the Expired flow. */
  revalidationConfirmations: number;
  /** Days an Expired posting is kept before the automatic deletion removes it (0 = the next pass). */
  expiredDeleteGraceDays: number;
  /** A posting older than this many days becomes Expired. */
  staleMaxAgeDays: number;
}

/** Every row behind this policy with its seed: the retry rows plus the two posting deletion days Config edits with them. */
export const RETRY_CONFIG_SEED: ReadonlyArray<readonly [string, string]> = [
  ...RETRIEVAL_RETRY_SEED,
  ...(["expired_auto_delete_grace_days", "stale_posting_max_age_days"] as const).map((k) => [k, RUNTIME_SETTING_SEEDS[k]] as const),
];
export const RETRY_CONFIG_KEYS: readonly string[] = RETRY_CONFIG_SEED.map(([k]) => k);

export class RetryConfigError extends Error {
  readonly key: string;
  constructor(key: string, message: string) {
    super(`${key}: ${message}`);
    this.name = "RetryConfigError";
    this.key = key;
  }
}

const posInt = (key: string, raw: string): number => {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new RetryConfigError(key, `expected a positive integer, got "${raw}"`);
  return n;
};

const nonNegInt = (key: string, raw: string): number => {
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isInteger(n) || n < 0) throw new RetryConfigError(key, `expected a non-negative integer, got "${raw}"`);
  return n;
};

/** Parses the rows (key -> raw string) into a policy; throws RetryConfigError naming the first invalid key. */
export function parseRetryPolicy(values: Record<string, string>): RetryPolicy {
  const get = (key: string): string => {
    const v = values[key];
    if (v === undefined) throw new RetryConfigError(key, "missing");
    return v;
  };

  const backoffRaw = get("retrieval_retry_backoff_minutes");
  const backoffMinutes = backoffRaw.split(",").map((p) => p.trim());
  if (backoffMinutes.length === 0 || backoffMinutes.some((p) => !/^\d+$/.test(p) || Number(p) <= 0)) {
    throw new RetryConfigError("retrieval_retry_backoff_minutes", `expected a comma-separated list of positive integers, got "${backoffRaw}"`);
  }

  const mismatchAction = get("retrieval_retry_mismatch_action");
  if (!(MISMATCH_ACTIONS as readonly string[]).includes(mismatchAction)) {
    throw new RetryConfigError("retrieval_retry_mismatch_action", `expected one of ${MISMATCH_ACTIONS.join("|")}, got "${mismatchAction}"`);
  }



  return {
    backoffMinutes: backoffMinutes.map(Number),
    maxIntervalMinutes: posInt("retrieval_retry_max_interval_minutes", get("retrieval_retry_max_interval_minutes")),
    maxAttempts: posInt("retrieval_retry_max_attempts", get("retrieval_retry_max_attempts")),
    horizonHours: posInt("retrieval_retry_horizon_hours", get("retrieval_retry_horizon_hours")),
    batchSize: posInt("retrieval_retry_batch_size", get("retrieval_retry_batch_size")),
    httpTimeoutMs: posInt("retrieval_retry_http_timeout_ms", get("retrieval_retry_http_timeout_ms")),
    browserTimeoutMs: posInt("retrieval_retry_browser_timeout_ms", get("retrieval_retry_browser_timeout_ms")),
    browserHydrationMs: posInt("retrieval_retry_browser_hydration_ms", get("retrieval_retry_browser_hydration_ms")),
    mismatchAction: mismatchAction as MismatchAction,
    maxParallelLanes: posInt("retrieval_retry_max_parallel_lanes", get("retrieval_retry_max_parallel_lanes")),
    cycleBudgetMinutes: posInt("retrieval_retry_cycle_budget_minutes", get("retrieval_retry_cycle_budget_minutes")),
    notFoundConfirmations: posInt("retrieval_retry_not_found_confirmations", get("retrieval_retry_not_found_confirmations")),
    throttleJitterPercent: (() => { const n = nonNegInt("retrieval_retry_throttle_jitter_percent", get("retrieval_retry_throttle_jitter_percent")); if (n > 90) throw new RetryConfigError("retrieval_retry_throttle_jitter_percent", `expected 0..90, got "${n}"`); return n; })(),
    boardRunCap: posInt("retrieval_retry_board_run_cap", get("retrieval_retry_board_run_cap")),
    fairWindowFactor: posInt("retrieval_retry_fair_window_factor", get("retrieval_retry_fair_window_factor")),
    expiredRecheckIntervalHours: posInt("retrieval_retry_expired_recheck_interval_hours", get("retrieval_retry_expired_recheck_interval_hours")),
    expiredRecheckBatch: posInt("retrieval_retry_expired_recheck_batch", get("retrieval_retry_expired_recheck_batch")),
    revalidationIntervalHours: posInt("retrieval_retry_revalidation_interval_hours", get("retrieval_retry_revalidation_interval_hours")),
    revalidationBatch: posInt("retrieval_retry_revalidation_batch", get("retrieval_retry_revalidation_batch")),
    revalidationConfirmations: posInt("retrieval_retry_revalidation_confirmations", get("retrieval_retry_revalidation_confirmations")),
    expiredDeleteGraceDays: nonNegInt("expired_auto_delete_grace_days", get("expired_auto_delete_grace_days")),
    staleMaxAgeDays: posInt("stale_posting_max_age_days", get("stale_posting_max_age_days")),
  };
}

/** Reads the policy fresh from runtime_settings (a Config edit applies on the next call). Missing rows are re-seeded first. */
export async function readRetryPolicy(db: DbDriver): Promise<RetryPolicy> {
  const load = async () => {
    const rows = await db.query<{ key: string; value: string }>(
      `SELECT key, value FROM runtime_settings WHERE key IN (${RETRY_CONFIG_KEYS.map(() => "?").join(",")})`,
      [...RETRY_CONFIG_KEYS],
    );
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  };
  let values = await load();
  if (RETRY_CONFIG_KEYS.some((k) => values[k] === undefined)) {
    const ts = new Date().toISOString();
    for (const [key, value] of RETRY_CONFIG_SEED) {
      await db.exec("INSERT INTO runtime_settings(key, value, updated_at) VALUES(?,?,?) ON CONFLICT(key) DO NOTHING", [key, value, ts]);
    }
    values = await load();
  }
  return parseRetryPolicy(values);
}

/**
 * Seconds until the next attempt after `attemptsMade` attempts: the configured step (the last one repeats), never more than
 * the configured maximum interval. A server `Retry-After` wins over the step but is capped by the same maximum.
 */
export function nextIntervalSeconds(policy: RetryPolicy, attemptsMade: number, retryAfterSeconds?: number | null): number {
  const capSeconds = policy.maxIntervalMinutes * 60;
  if (retryAfterSeconds != null && retryAfterSeconds > 0) return Math.min(Math.ceil(retryAfterSeconds), capSeconds);
  const idx = Math.min(Math.max(attemptsMade, 1), policy.backoffMinutes.length) - 1;
  return Math.min(policy.backoffMinutes[idx] * 60, capSeconds);
}

// --- Config surface (Task #499) -------------------------------------------------------------------------------------

/** The editable fields of the policy and the runtime_settings key each one is stored under. */
export const RETRY_FIELD_KEYS = {
  backoffMinutes: "retrieval_retry_backoff_minutes",
  maxIntervalMinutes: "retrieval_retry_max_interval_minutes",
  maxAttempts: "retrieval_retry_max_attempts",
  horizonHours: "retrieval_retry_horizon_hours",
  batchSize: "retrieval_retry_batch_size",
  httpTimeoutMs: "retrieval_retry_http_timeout_ms",
  browserTimeoutMs: "retrieval_retry_browser_timeout_ms",
  browserHydrationMs: "retrieval_retry_browser_hydration_ms",
  mismatchAction: "retrieval_retry_mismatch_action",
  maxParallelLanes: "retrieval_retry_max_parallel_lanes",
  cycleBudgetMinutes: "retrieval_retry_cycle_budget_minutes",
  notFoundConfirmations: "retrieval_retry_not_found_confirmations",
  throttleJitterPercent: "retrieval_retry_throttle_jitter_percent",
  boardRunCap: "retrieval_retry_board_run_cap",
  fairWindowFactor: "retrieval_retry_fair_window_factor",
  expiredRecheckIntervalHours: "retrieval_retry_expired_recheck_interval_hours",
  expiredRecheckBatch: "retrieval_retry_expired_recheck_batch",
  revalidationIntervalHours: "retrieval_retry_revalidation_interval_hours",
  revalidationBatch: "retrieval_retry_revalidation_batch",
  revalidationConfirmations: "retrieval_retry_revalidation_confirmations",
  expiredDeleteGraceDays: "expired_auto_delete_grace_days",
  staleMaxAgeDays: "stale_posting_max_age_days",
} as const satisfies Record<keyof RetryPolicy, string>;

export type RetryPolicyPatch = Partial<RetryPolicy>;

/** The raw rows a patch would write, keyed by runtime_settings key. Unknown fields are a configuration error. */
export function patchToRaw(patch: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [field, value] of Object.entries(patch)) {
    const key = (RETRY_FIELD_KEYS as Record<string, string>)[field];
    if (!key) throw new RetryConfigError(field, "is not a retrieval retry setting");
    if (field === "backoffMinutes") out[key] = Array.isArray(value) ? value.join(",") : String(value);
    else out[key] = String(value);
  }
  return out;
}

/** Validates a patch against the current raw values; returns the raw rows to write, or throws a RetryConfigError naming the key. */
export function validateRetryPatch(currentRaw: Record<string, string>, patch: Record<string, unknown>): Record<string, string> {
  const raw = patchToRaw(patch);
  parseRetryPolicy({ ...currentRaw, ...raw });
  return raw;
}
