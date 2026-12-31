// persistence-role: store — owner of its tables; every statement goes through DbDriver / the caller connection
// lib/onboarding-observability-settings.ts — Taiga SCOPE Task #732 (Story #731): the ONE typed contract for the onboarding
// observability settings kept in runtime_settings. Keys, defaults, validation and the read/update pair live here only;
// the /system/settings route and the later consumers (Task #738 collector/GC + card, Task #737 alert thresholds) import
// this module instead of re-deriving them. Changes are prospective: nothing here rewrites or deletes historical buckets.
import type { ClockPort } from "./runtime-settings-store.ts";

export interface OnboardingObservabilityRetention {
  detailedDays: number;
  hourlyDays: number;
  laneProviderDays: number;
}

/** Alert thresholds (Task #737). null = disabled (never zero); the starvation default is 2 x the current aggregation interval. */
export interface OnboardingAlertThresholds {
  executionStarvationMinutes: number;
  coverageGapIntervals: number;
  queueDepthWarning: number | null;
  lowSlotUtilization: { thresholdPercent: number; durationMinutes: number } | null;
  successRatioWarning: number | null;
}

export interface OnboardingObservabilitySettings {
  aggregationIntervalMinutes: number;
  retention: OnboardingObservabilityRetention;
  alerts: OnboardingAlertThresholds;
}

export interface OnboardingObservabilityPatch {
  aggregationIntervalMinutes?: unknown;
  retention?: { detailedDays?: unknown; hourlyDays?: unknown; laneProviderDays?: unknown };
  alerts?: { executionStarvationMinutes?: unknown; coverageGapIntervals?: unknown; queueDepthWarning?: unknown; lowSlotUtilization?: unknown; successRatioWarning?: unknown };
}

export const ONBOARDING_OBSERVABILITY_DEFAULTS: OnboardingObservabilitySettings = {
  aggregationIntervalMinutes: 5,
  retention: { detailedDays: 30, hourlyDays: 60, laneProviderDays: 90 },
  // executionStarvationMinutes here is only the value for the default 5-minute interval; the effective default is always 2 x the current interval.
  alerts: { executionStarvationMinutes: 10, coverageGapIntervals: 2, queueDepthWarning: null, lowSlotUtilization: null, successRatioWarning: null },
};
export const STARVATION_DEFAULT_INTERVALS = 2;

/** The effective default of the starvation threshold for a given aggregation interval. */
export const defaultStarvationMinutes = (aggregationIntervalMinutes: number): number => STARVATION_DEFAULT_INTERVALS * aggregationIntervalMinutes;

export const ALERT_RANGES = {
  durationMinutes: { min: 1, max: 1440 },
  coverageGapIntervals: { min: 1, max: 288 },
  queueDepth: { min: 1, max: 1_000_000 },
  percent: { min: 1, max: 100 },
} as const;

export const AGGREGATION_INTERVAL_RANGE = { min: 1, max: 60 } as const;
export const RETENTION_MAX_DAYS = 365;

/** runtime_settings keys, namespaced so they cannot collide with another feature. Alert-threshold keys (Task #737) extend this map additively. */
export const ONBOARDING_OBSERVABILITY_KEYS = {
  aggregationIntervalMinutes: "onboarding_observability.aggregation_interval_minutes",
  detailedDays: "onboarding_observability.retention_detailed_days",
  hourlyDays: "onboarding_observability.retention_hourly_days",
  laneProviderDays: "onboarding_observability.retention_lane_provider_days",
  // Task #737 alert thresholds. An absent row means the default (starvation: 2 x interval; the nullable ones: disabled).
  alertExecutionStarvationMinutes: "onboarding_observability.alert_execution_starvation_minutes",
  alertCoverageGapIntervals: "onboarding_observability.alert_coverage_gap_intervals",
  alertQueueDepth: "onboarding_observability.alert_queue_depth",
  alertLowSlotPercent: "onboarding_observability.alert_low_slot_utilization_percent",
  alertLowSlotMinutes: "onboarding_observability.alert_low_slot_utilization_minutes",
  alertSuccessRatioPercent: "onboarding_observability.alert_success_ratio_percent",
} as const;

const systemClock: ClockPort = { nowIso: () => new Date().toISOString() };
const isWholeNumber = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

/** Validates a whole effective block (interval, retention and alerts); returns the first problem or null. */
export function validateOnboardingObservabilitySettings(block: OnboardingObservabilitySettings): string | null {
  return validateBlockBase(block) ?? validateAlertThresholds(block.alerts, block.aggregationIntervalMinutes);
}

function validateBlockBase(block: Pick<OnboardingObservabilitySettings, "aggregationIntervalMinutes" | "retention">): string | null {
  const { aggregationIntervalMinutes: interval, retention: r } = block;
  if (!isWholeNumber(interval) || interval < AGGREGATION_INTERVAL_RANGE.min || interval > AGGREGATION_INTERVAL_RANGE.max) {
    return `aggregationIntervalMinutes must be a whole number from ${AGGREGATION_INTERVAL_RANGE.min} to ${AGGREGATION_INTERVAL_RANGE.max}`;
  }
  for (const [name, v] of [["detailedDays", r.detailedDays], ["hourlyDays", r.hourlyDays], ["laneProviderDays", r.laneProviderDays]] as const) {
    if (!isWholeNumber(v) || v < 1 || v > RETENTION_MAX_DAYS) return `retention.${name} must be a whole number from 1 to ${RETENTION_MAX_DAYS}`;
  }
  if (!(r.detailedDays <= r.hourlyDays && r.hourlyDays <= r.laneProviderDays)) {
    return "retention must satisfy detailedDays <= hourlyDays <= laneProviderDays";
  }
  return null;
}

const inRange = (v: unknown, r: { min: number; max: number }): v is number => isWholeNumber(v) && v >= r.min && v <= r.max;

/** Validates the alert thresholds against the aggregation interval (a duration shorter than one interval can never be established). */
export function validateAlertThresholds(a: OnboardingAlertThresholds | undefined, intervalMinutes: number): string | null {
  if (a === null || typeof a !== "object") return "alerts must be an object";
  const d = ALERT_RANGES.durationMinutes;
  if (!inRange(a.executionStarvationMinutes, d) || a.executionStarvationMinutes < intervalMinutes) {
    return `alerts.executionStarvationMinutes must be a whole number from ${Math.max(d.min, intervalMinutes)} (at least one aggregation interval) to ${d.max}`;
  }
  if (!inRange(a.coverageGapIntervals, ALERT_RANGES.coverageGapIntervals)) return `alerts.coverageGapIntervals must be a whole number from ${ALERT_RANGES.coverageGapIntervals.min} to ${ALERT_RANGES.coverageGapIntervals.max}`;
  if (a.queueDepthWarning !== null && !inRange(a.queueDepthWarning, ALERT_RANGES.queueDepth)) return `alerts.queueDepthWarning must be null (disabled) or a whole number from ${ALERT_RANGES.queueDepth.min} to ${ALERT_RANGES.queueDepth.max}`;
  if (a.lowSlotUtilization !== null) {
    const l = a.lowSlotUtilization;
    if (typeof l !== "object" || !inRange(l.thresholdPercent, ALERT_RANGES.percent)) return `alerts.lowSlotUtilization.thresholdPercent must be a whole number from ${ALERT_RANGES.percent.min} to ${ALERT_RANGES.percent.max}`;
    if (!inRange(l.durationMinutes, d) || l.durationMinutes < intervalMinutes) return `alerts.lowSlotUtilization.durationMinutes must be a whole number from ${Math.max(d.min, intervalMinutes)} (at least one aggregation interval) to ${d.max}`;
  }
  if (a.successRatioWarning !== null && !inRange(a.successRatioWarning, ALERT_RANGES.percent)) return `alerts.successRatioWarning must be null (disabled) or a whole number from ${ALERT_RANGES.percent.min} to ${ALERT_RANGES.percent.max}`;
  return null;
}

function parseStored(raw: string | null, fallback: number): number {
  if (raw === null || !/^\d+$/.test(raw)) return fallback;
  return Number(raw);
}

function parseNullable(raw: string | null): number | null {
  return raw === null || !/^\d+$/.test(raw) ? null : Number(raw);
}

/** The alert thresholds from stored rows: absent = default, an unreadable row is disabled/default (never a fake number). */
function alertsFromLookup(get: (key: string) => string | null, intervalMinutes: number): OnboardingAlertThresholds {
  const d = ONBOARDING_OBSERVABILITY_DEFAULTS.alerts;
  const pct = parseNullable(get(ONBOARDING_OBSERVABILITY_KEYS.alertLowSlotPercent));
  const mins = parseNullable(get(ONBOARDING_OBSERVABILITY_KEYS.alertLowSlotMinutes));
  return {
    executionStarvationMinutes: parseStored(get(ONBOARDING_OBSERVABILITY_KEYS.alertExecutionStarvationMinutes), defaultStarvationMinutes(intervalMinutes)),
    coverageGapIntervals: parseStored(get(ONBOARDING_OBSERVABILITY_KEYS.alertCoverageGapIntervals), d.coverageGapIntervals),
    queueDepthWarning: parseNullable(get(ONBOARDING_OBSERVABILITY_KEYS.alertQueueDepth)),
    lowSlotUtilization: pct !== null && mins !== null ? { thresholdPercent: pct, durationMinutes: mins } : null,
    successRatioWarning: parseNullable(get(ONBOARDING_OBSERVABILITY_KEYS.alertSuccessRatioPercent)),
  };
}

/** Builds the effective block from a key->raw-value lookup: stored rows over the defaults. A corrupt or inconsistent stored section reads as that section's defaults, never as a half-valid mix. */
function blockFromLookup(get: (key: string) => string | null): OnboardingObservabilitySettings {
  const d = ONBOARDING_OBSERVABILITY_DEFAULTS;
  const base = {
    aggregationIntervalMinutes: parseStored(get(ONBOARDING_OBSERVABILITY_KEYS.aggregationIntervalMinutes), d.aggregationIntervalMinutes),
    retention: {
      detailedDays: parseStored(get(ONBOARDING_OBSERVABILITY_KEYS.detailedDays), d.retention.detailedDays),
      hourlyDays: parseStored(get(ONBOARDING_OBSERVABILITY_KEYS.hourlyDays), d.retention.hourlyDays),
      laneProviderDays: parseStored(get(ONBOARDING_OBSERVABILITY_KEYS.laneProviderDays), d.retention.laneProviderDays),
    },
  };
  const baseOk = validateBlockBase(base) === null;
  const effective = baseOk ? base : { aggregationIntervalMinutes: d.aggregationIntervalMinutes, retention: structuredClone(d.retention) };
  const alerts = alertsFromLookup(get, effective.aggregationIntervalMinutes);
  const alertsOk = validateAlertThresholds(alerts, effective.aggregationIntervalMinutes) === null;
  return { ...effective, alerts: alertsOk ? alerts : { ...d.alerts, executionStarvationMinutes: defaultStarvationMinutes(effective.aggregationIntervalMinutes) } };
}

/** The effective block for async consumers (the orchestrator's DbDriver): same keys, defaults and validation, one read. */
export async function readOnboardingObservabilitySettings(db: { query<T>(sql: string, params?: unknown[]): Promise<T[]> }): Promise<OnboardingObservabilitySettings> {
  const keys = Object.values(ONBOARDING_OBSERVABILITY_KEYS);
  const rows = await db.query<{ key: string; value: string }>(`SELECT key, value FROM runtime_settings WHERE key IN (${keys.map(() => "?").join(",")})`, keys);
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  return blockFromLookup((key) => byKey.get(key) ?? null);
}


import type { DbDriver } from "../src/db/driver.ts";

export async function resolveOnboardingObservabilityPatchAsync(
  db: DbDriver,
  patch: unknown,
): Promise<{ ok: true; block: OnboardingObservabilitySettings; writeStarvation: boolean } | { ok: false; reason: string }> {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return { ok: false, reason: "onboardingObservability must be an object" };
  const p = patch as OnboardingObservabilityPatch;
  for (const [name, v] of [["retention", p.retention], ["alerts", p.alerts]] as const) {
    if (v !== undefined && (v === null || typeof v !== "object" || Array.isArray(v))) return { ok: false, reason: `onboardingObservability.${name} must be an object` };
  }
  const [current, starvationRows] = await Promise.all([
    readOnboardingObservabilitySettings(db),
    db.query<{ value: string }>("SELECT value FROM runtime_settings WHERE key = ?", [ONBOARDING_OBSERVABILITY_KEYS.alertExecutionStarvationMinutes]),
  ]);
  const pa = p.alerts ?? {};
  const writeStarvation = pa.executionStarvationMinutes !== undefined || starvationRows.length > 0;
  const nextInterval = p.aggregationIntervalMinutes === undefined ? current.aggregationIntervalMinutes : p.aggregationIntervalMinutes;
  let lowSlot: unknown = current.alerts.lowSlotUtilization;
  if (pa.lowSlotUtilization !== undefined) {
    if (pa.lowSlotUtilization === null) lowSlot = null;
    else if (typeof pa.lowSlotUtilization !== "object" || Array.isArray(pa.lowSlotUtilization)) return { ok: false, reason: "alerts.lowSlotUtilization must be null (disabled) or an object" };
    else lowSlot = { ...(current.alerts.lowSlotUtilization ?? {}), ...(pa.lowSlotUtilization as object) };
  }
  const block = {
    aggregationIntervalMinutes: p.aggregationIntervalMinutes === undefined ? current.aggregationIntervalMinutes : p.aggregationIntervalMinutes,
    retention: {
      detailedDays: p.retention?.detailedDays === undefined ? current.retention.detailedDays : p.retention.detailedDays,
      hourlyDays: p.retention?.hourlyDays === undefined ? current.retention.hourlyDays : p.retention.hourlyDays,
      laneProviderDays: p.retention?.laneProviderDays === undefined ? current.retention.laneProviderDays : p.retention.laneProviderDays,
    },
    alerts: {
      executionStarvationMinutes: pa.executionStarvationMinutes !== undefined ? pa.executionStarvationMinutes : writeStarvation ? current.alerts.executionStarvationMinutes : typeof nextInterval === "number" && Number.isInteger(nextInterval) ? defaultStarvationMinutes(nextInterval) : current.alerts.executionStarvationMinutes,
      coverageGapIntervals: pa.coverageGapIntervals === undefined ? current.alerts.coverageGapIntervals : pa.coverageGapIntervals,
      queueDepthWarning: pa.queueDepthWarning === undefined ? current.alerts.queueDepthWarning : pa.queueDepthWarning,
      lowSlotUtilization: lowSlot,
      successRatioWarning: pa.successRatioWarning === undefined ? current.alerts.successRatioWarning : pa.successRatioWarning,
    },
  } as OnboardingObservabilitySettings;
  const problem = validateOnboardingObservabilitySettings(block);
  if (problem) return { ok: false, reason: problem };
  return { ok: true, block, writeStarvation };
}

export async function setOnboardingObservabilitySettingsAsync(
  db: DbDriver,
  block: OnboardingObservabilitySettings,
  opts: { writeStarvation?: boolean; now?: string } = {},
): Promise<OnboardingObservabilitySettings> {
  const problem = validateOnboardingObservabilitySettings(block);
  if (problem) throw new Error(problem);
  const K = ONBOARDING_OBSERVABILITY_KEYS;
  const now = opts.now ?? new Date().toISOString();
  const upsert = async (tx: DbDriver, key: string, value: number) => tx.exec(
    "INSERT INTO runtime_settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
    [key, String(value), now],
  );
  const nullable = async (tx: DbDriver, key: string, value: number | null) => value === null ? tx.exec("DELETE FROM runtime_settings WHERE key = ?", [key]) : upsert(tx, key, value);
  await db.transaction(async (tx) => {
    await upsert(tx, K.aggregationIntervalMinutes, block.aggregationIntervalMinutes);
    await upsert(tx, K.detailedDays, block.retention.detailedDays);
    await upsert(tx, K.hourlyDays, block.retention.hourlyDays);
    await upsert(tx, K.laneProviderDays, block.retention.laneProviderDays);
    const a = block.alerts;
    if (opts.writeStarvation !== false) await upsert(tx, K.alertExecutionStarvationMinutes, a.executionStarvationMinutes);
    await upsert(tx, K.alertCoverageGapIntervals, a.coverageGapIntervals);
    await nullable(tx, K.alertQueueDepth, a.queueDepthWarning);
    await nullable(tx, K.alertLowSlotPercent, a.lowSlotUtilization?.thresholdPercent ?? null);
    await nullable(tx, K.alertLowSlotMinutes, a.lowSlotUtilization?.durationMinutes ?? null);
    await nullable(tx, K.alertSuccessRatioPercent, a.successRatioWarning);
  });
  return readOnboardingObservabilitySettings(db);
}
